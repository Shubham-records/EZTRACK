"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  OctagonAlert,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Send,
  X,
} from "lucide-react";
import { saFetch } from "./saApi";

const USE_META = [
  { use: "ADMISSION", label: "Admission", defaultHeaderType: "IMAGE" },
  { use: "RE_ADMISSION", label: "Re-Admission", defaultHeaderType: "IMAGE" },
  { use: "RENEWAL", label: "Renewal", defaultHeaderType: "IMAGE" },
  { use: "PROTEIN", label: "Protein", defaultHeaderType: "IMAGE" },
  { use: "PLAN_BEFORE", label: "Plan Expiry Alert", defaultHeaderType: "NONE" },
  { use: "PLAN_EXPIRY", label: "Plan expiry", defaultHeaderType: "NONE" },
  { use: "PLAN_GRACE", label: "Plan Expiry Grace", defaultHeaderType: "NONE" },
];

const ALLOWED_VARIABLES = [
  "customerName",
  "gymName",
  "receiptNumber",
  "total",
  "paidAmount",
  "balance",
  "expiryDate",
  "daysLeft",
  "gymPhone",
  "planType",
  "planPeriod",
  "date",
  "paymentMode",
  "branchName",
];

const VAR_RE = /\{([A-Za-z0-9_]+)\}/g;

const inputCls =
  "w-full px-3 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm text-zinc-900 dark:text-white focus:ring-2 focus:ring-primary focus:border-transparent outline-none";

function extractVariables(body) {
  const seen = new Set();
  const ordered = [];
  const text = body || "";
  let match;
  VAR_RE.lastIndex = 0;
  while ((match = VAR_RE.exec(text)) !== null) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      ordered.push(name);
    }
  }
  return ordered;
}

function renderLocalPreview(body, samples) {
  const map = samples || {};
  return (body || "").replace(/\{([A-Za-z0-9_]+)\}/g, (_, name) => {
    const val = map[name];
    return val !== undefined && val !== null && String(val).trim()
      ? String(val).trim()
      : `[${name}]`;
  });
}

function formatMoney(val) {
  if (val === null || val === undefined || val === "") return "—";
  const num = Number(val);
  if (!Number.isFinite(num)) return "—";
  return `Rs ${num.toFixed(2)}`;
}

function formatRateInput(cost) {
  if (cost === null || cost === undefined || cost === "") return "";
  const num = Number(cost);
  if (!Number.isFinite(num)) return "";
  return String(Number(num.toFixed(4)));
}

function formatError(err, fallback = "Something went wrong.") {
  const detail = err?.data?.detail;
  if (detail && typeof detail === "object" && !Array.isArray(detail)) {
    if (typeof detail.message === "string" && detail.message.trim()) {
      return detail.message;
    }
    if (Array.isArray(detail.errors) && detail.errors.length > 0) {
      return String(detail.errors[0]);
    }
    return fallback;
  }
  if (typeof detail === "string" && detail.trim()) {
    return detail;
  }
  const msg = typeof err?.message === "string" ? err.message.trim() : "";
  if (
    !err?.status &&
    (!msg ||
      msg === "Failed to fetch" ||
      msg.startsWith("NetworkError") ||
      msg.startsWith("Load failed") ||
      err?.name === "TypeError")
  ) {
    return "No answer from the server. Try again.";
  }
  if (!msg || msg === "[object Object]") {
    return fallback;
  }
  return msg;
}

function SectionLoadError({ message, retrying, testId, onRetry }) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 p-4 rounded-lg bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm"
    >
      <div className="flex items-center gap-2">
        <AlertCircle size={16} className="shrink-0" />
        <span>{message}</span>
      </div>
      <button
        type="button"
        data-testid={testId}
        disabled={retrying}
        onClick={onRetry}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-zinc-800 border border-rose-200 dark:border-rose-700 text-xs font-semibold text-rose-700 dark:text-rose-200 hover:bg-rose-100 dark:hover:bg-zinc-700 cursor-pointer disabled:opacity-50"
      >
        <RefreshCw size={13} />
        <span>{retrying ? "Retrying..." : "Retry"}</span>
      </button>
    </div>
  );
}

export default function WhatsAppPage() {
  const [templates, setTemplates] = useState([]);
  const [rates, setRates] = useState([]);
  const [gyms, setGyms] = useState([]);
  const [stopped, setStopped] = useState(null);

  const [templatesLoadFailed, setTemplatesLoadFailed] = useState(false);
  const [ratesLoadFailed, setRatesLoadFailed] = useState(false);
  const [gymsLoadFailed, setGymsLoadFailed] = useState(false);
  const [sendingLoadFailed, setSendingLoadFailed] = useState(false);
  const [retryingSection, setRetryingSection] = useState("");

  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState({ type: "", text: "" });

  // Editor state
  const [editor, setEditor] = useState(null);
  const [editorError, setEditorError] = useState("");
  const [validation, setValidation] = useState({
    valid: false,
    errors: [],
    warnings: [],
    preview: "",
  });
  const [validating, setValidating] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishConfirmOpen, setPublishConfirmOpen] = useState(false);

  // Rates state
  const [savingRates, setSavingRates] = useState(false);

  // Stop switch confirmation
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [togglingStop, setTogglingStop] = useState(false);

  const bodyRef = useRef(null);
  const validateTimerRef = useRef(null);
  const validateReqRef = useRef(0);
  const skipNextDebounceRef = useRef(false);
  const editorSessionRef = useRef(0);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setBanner({ type: "", text: "" });
    const [tplRes, rateRes, gymRes, sendingRes] = await Promise.allSettled([
      saFetch("/api/superadmin/whatsapp/templates"),
      saFetch("/api/superadmin/whatsapp/rates"),
      saFetch("/api/superadmin/whatsapp/gyms"),
      saFetch("/api/superadmin/whatsapp/sending"),
    ]);

    let firstErr = null;

    if (tplRes.status === "fulfilled") {
      setTemplates(Array.isArray(tplRes.value) ? tplRes.value : []);
      setTemplatesLoadFailed(false);
    } else {
      setTemplatesLoadFailed(true);
      firstErr = firstErr || tplRes.reason;
    }

    if (rateRes.status === "fulfilled") {
      setRates(
        Array.isArray(rateRes.value)
          ? rateRes.value.map((r) => ({ ...r, costInput: formatRateInput(r.cost) }))
          : []
      );
      setRatesLoadFailed(false);
    } else {
      setRatesLoadFailed(true);
      firstErr = firstErr || rateRes.reason;
    }

    if (gymRes.status === "fulfilled") {
      setGyms(Array.isArray(gymRes.value) ? gymRes.value : []);
      setGymsLoadFailed(false);
    } else {
      setGymsLoadFailed(true);
      firstErr = firstErr || gymRes.reason;
    }

    if (sendingRes.status === "fulfilled") {
      setStopped(Boolean(sendingRes.value?.stopped));
      setSendingLoadFailed(false);
    } else {
      setStopped(null);
      setSendingLoadFailed(true);
      firstErr = firstErr || sendingRes.reason;
    }

    if (firstErr) {
      setBanner({
        type: "error",
        text: formatError(firstErr, "Could not load WhatsApp settings."),
      });
    }
    setLoading(false);
  }, []);

  const retrySection = useCallback(async (section) => {
    setRetryingSection(section);
    setBanner({ type: "", text: "" });
    try {
      if (section === "templates") {
        const data = await saFetch("/api/superadmin/whatsapp/templates");
        setTemplates(Array.isArray(data) ? data : []);
        setTemplatesLoadFailed(false);
      } else if (section === "rates") {
        const data = await saFetch("/api/superadmin/whatsapp/rates");
        setRates(
          Array.isArray(data)
            ? data.map((r) => ({ ...r, costInput: formatRateInput(r.cost) }))
            : []
        );
        setRatesLoadFailed(false);
      } else if (section === "gyms") {
        const data = await saFetch("/api/superadmin/whatsapp/gyms");
        setGyms(Array.isArray(data) ? data : []);
        setGymsLoadFailed(false);
      } else if (section === "sending") {
        const data = await saFetch("/api/superadmin/whatsapp/sending");
        setStopped(Boolean(data?.stopped));
        setSendingLoadFailed(false);
      }
    } catch (err) {
      setBanner({
        type: "error",
        text: formatError(err, "Could not load WhatsApp settings."),
      });
    } finally {
      setRetryingSection("");
    }
  }, []);

  useEffect(() => {
    loadAll();
    return () => {
      if (validateTimerRef.current) clearTimeout(validateTimerRef.current);
    };
  }, [loadAll]);

  const newestByUse = useMemo(() => {
    const map = {};
    for (const tpl of templates) {
      const existing = map[tpl.use];
      if (!existing || tpl.version > existing.version) {
        map[tpl.use] = tpl;
      }
    }
    return map;
  }, [templates]);

  const runValidate = useCallback(async (draft) => {
    if (!draft || draft.readOnly) return;
    const reqId = ++validateReqRef.current;
    setValidating(true);
    try {
      const res = await saFetch("/api/superadmin/whatsapp/templates/validate", {
        method: "POST",
        body: {
          name: draft.name || undefined,
          category: draft.category,
          body: draft.body,
          samples: draft.samples,
          headerType: draft.headerType,
        },
      });
      if (validateReqRef.current !== reqId) return;
      setValidation({
        valid: Boolean(res?.valid),
        errors: Array.isArray(res?.errors) ? res.errors : [],
        warnings: Array.isArray(res?.warnings) ? res.warnings : [],
        preview: res?.preview || "",
      });
    } catch (err) {
      if (validateReqRef.current !== reqId) return;
      setValidation({
        valid: false,
        errors: [formatError(err, "Validation failed.")],
        warnings: [],
        preview: renderLocalPreview(draft.body, draft.samples),
      });
    } finally {
      if (validateReqRef.current === reqId) {
        setValidating(false);
      }
    }
  }, []);

  // Debounce validate calls about 400 ms after changes.
  useEffect(() => {
    if (!editor || editor.readOnly) return undefined;
    if (skipNextDebounceRef.current) {
      skipNextDebounceRef.current = false;
      return undefined;
    }
    if (validateTimerRef.current) clearTimeout(validateTimerRef.current);
    setValidating(true);
    validateTimerRef.current = setTimeout(() => {
      runValidate(editor);
    }, 400);
    return () => {
      if (validateTimerRef.current) clearTimeout(validateTimerRef.current);
    };
  }, [
    editor?.body,
    editor?.category,
    editor?.headerType,
    editor?.samples,
    editor?.readOnly,
    runValidate,
  ]);

  const openEditorForDraft = (meta, tpl) => {
    editorSessionRef.current += 1;
    const draft = {
      id: tpl?.id || null,
      use: meta.use,
      label: meta.label,
      version: tpl ? tpl.version : 1,
      name: tpl?.name || `ez_${meta.use.toLowerCase()}_v1`,
      language: tpl?.language || "en",
      category: tpl?.category || "UTILITY",
      headerType: tpl?.headerType || meta.defaultHeaderType || "NONE",
      body: tpl?.body || "",
      samples: { ...(tpl?.samples || {}) },
      readOnly: false,
    };
    setSavingDraft(false);
    setPublishing(false);
    setEditorError("");
    skipNextDebounceRef.current = true;
    setEditor(draft);
    runValidate(draft);
  };

  const openViewerForPublished = (meta, tpl) => {
    editorSessionRef.current += 1;
    setSavingDraft(false);
    setPublishing(false);
    setEditorError("");
    setValidation({ valid: true, errors: [], warnings: [], preview: tpl.preview || "" });
    setEditor({
      id: tpl.id,
      use: meta.use,
      label: meta.label,
      version: tpl.version,
      name: tpl.name,
      language: tpl.language || "en",
      category: tpl.category,
      headerType: tpl.headerType || "NONE",
      body: tpl.body,
      samples: { ...(tpl.samples || {}) },
      readOnly: true,
    });
  };

  const openNewVersionFromPublished = (meta, tpl) => {
    editorSessionRef.current += 1;
    const nextVer = (tpl?.version || 1) + 1;
    const draft = {
      id: null,
      use: meta.use,
      label: meta.label,
      version: nextVer,
      name: `ez_${meta.use.toLowerCase()}_v${nextVer}`,
      language: tpl?.language || "en",
      category: tpl?.category || "UTILITY",
      headerType: tpl?.headerType || meta.defaultHeaderType || "NONE",
      body: tpl?.body || "",
      samples: { ...(tpl?.samples || {}) },
      readOnly: false,
    };
    setSavingDraft(false);
    setPublishing(false);
    setEditorError("");
    skipNextDebounceRef.current = true;
    setEditor(draft);
    runValidate(draft);
  };

  const closeEditor = () => {
    editorSessionRef.current += 1;
    if (validateTimerRef.current) clearTimeout(validateTimerRef.current);
    setPublishConfirmOpen(false);
    setSavingDraft(false);
    setPublishing(false);
    setEditor(null);
    setEditorError("");
  };

  const insertVariable = (varName) => {
    if (!editor || editor.readOnly) return;
    const token = `{${varName}}`;
    const el = bodyRef.current;
    const current = editor.body || "";
    if (!el) {
      setEditor((prev) => (prev ? { ...prev, body: `${current}${token}` } : prev));
      return;
    }
    const start = el.selectionStart ?? current.length;
    const end = el.selectionEnd ?? current.length;
    const nextBody = current.slice(0, start) + token + current.slice(end);
    setEditor((prev) => (prev ? { ...prev, body: nextBody } : prev));
    requestAnimationFrame(() => {
      if (bodyRef.current) {
        const pos = start + token.length;
        bodyRef.current.focus();
        bodyRef.current.setSelectionRange(pos, pos);
      }
    });
  };

  const persistDraft = async (draft) => {
    if (draft.id) {
      return saFetch(`/api/superadmin/whatsapp/templates/${draft.id}`, {
        method: "PATCH",
        body: {
          language: draft.language,
          category: draft.category,
          headerType: draft.headerType,
          body: draft.body,
          samples: draft.samples,
        },
      });
    }
    return saFetch("/api/superadmin/whatsapp/templates", {
      method: "POST",
      body: {
        use: draft.use,
        language: draft.language,
        category: draft.category,
        headerType: draft.headerType,
        body: draft.body,
        samples: draft.samples,
      },
    });
  };

  // A failed list load must not look like a failed save or publish.
  const reloadTemplates = async () => {
    try {
      const data = await saFetch("/api/superadmin/whatsapp/templates");
      setTemplates(Array.isArray(data) ? data : []);
      setTemplatesLoadFailed(false);
    } catch {
      setTemplatesLoadFailed(true);
    }
  };

  const handleSaveDraft = async () => {
    if (!editor || editor.readOnly) return;
    const session = editorSessionRef.current;
    const draftSnapshot = editor;
    setSavingDraft(true);
    setEditorError("");
    try {
      const saved = await persistDraft(draftSnapshot);
      setEditor((prev) =>
        prev &&
        !prev.readOnly &&
        prev.use === draftSnapshot.use &&
        editorSessionRef.current === session
          ? { ...prev, id: saved.id, version: saved.version, name: saved.name }
          : prev
      );
      setBanner({ type: "success", text: `${draftSnapshot.label} draft saved.` });
      await reloadTemplates();
    } catch (err) {
      if (editorSessionRef.current === session) {
        setEditorError(formatError(err, "Could not save draft."));
      }
    } finally {
      if (editorSessionRef.current === session) {
        setSavingDraft(false);
      }
    }
  };

  const handlePublishConfirm = async () => {
    if (!editor || editor.readOnly) return;
    const session = editorSessionRef.current;
    const draftSnapshot = editor;
    setPublishing(true);
    setEditorError("");
    try {
      const saved = await persistDraft(draftSnapshot);
      setEditor((prev) =>
        prev &&
        !prev.readOnly &&
        prev.use === draftSnapshot.use &&
        editorSessionRef.current === session
          ? { ...prev, id: saved.id, version: saved.version, name: saved.name }
          : prev
      );
      await saFetch(`/api/superadmin/whatsapp/templates/${saved.id}/publish`, {
        method: "POST",
      });
      if (editorSessionRef.current === session) {
        setPublishConfirmOpen(false);
        setEditor(null);
      }
      setBanner({ type: "success", text: `${draftSnapshot.label} v${saved.version} published.` });
      await reloadTemplates();
    } catch (err) {
      if (editorSessionRef.current === session) {
        setPublishConfirmOpen(false);
        setEditorError(formatError(err, "Could not publish template."));
      }
      // The draft can be saved already. Show it, so a second draft is not made.
      await reloadTemplates();
    } finally {
      if (editorSessionRef.current === session) {
        setPublishing(false);
      }
    }
  };

  const handleRateChange = (id, value) => {
    setRates((prev) =>
      prev.map((r) => (r.id === id ? { ...r, costInput: value } : r))
    );
  };

  const handleSaveRates = async () => {
    setBanner({ type: "", text: "" });
    const payload = [];
    for (const r of rates) {
      const trimmed = String(r.costInput ?? "").trim();
      if (!trimmed) {
        setBanner({ type: "error", text: "Enter valid non-negative costs." });
        return;
      }
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num < 0) {
        setBanner({ type: "error", text: "Enter valid non-negative costs." });
        return;
      }
      payload.push({
        provider: r.provider,
        category: r.category,
        unit: r.unit || "INR",
        cost: num.toFixed(4),
      });
    }
    setSavingRates(true);
    try {
      const updated = await saFetch("/api/superadmin/whatsapp/rates", {
        method: "PUT",
        body: { rates: payload },
      });
      setRates(
        Array.isArray(updated)
          ? updated.map((r) => ({ ...r, costInput: formatRateInput(r.cost) }))
          : []
      );
      setBanner({ type: "success", text: "Rates saved." });
    } catch (err) {
      setBanner({ type: "error", text: formatError(err, "Could not save rates.") });
    } finally {
      setSavingRates(false);
    }
  };

  const handleToggleSending = async () => {
    if (sendingLoadFailed || stopped === null) return;
    setTogglingStop(true);
    setBanner({ type: "", text: "" });
    try {
      const res = await saFetch("/api/superadmin/whatsapp/sending", {
        method: "PUT",
        body: { stopped: !stopped },
      });
      const nextStopped = Boolean(res?.stopped);
      setStopped(nextStopped);
      setStopConfirmOpen(false);
      setBanner({
        type: "success",
        text: nextStopped ? "All WhatsApp sending is stopped." : "WhatsApp sending is active.",
      });
    } catch (err) {
      setStopConfirmOpen(false);
      setBanner({ type: "error", text: formatError(err, "Could not change sending state.") });
    } finally {
      setTogglingStop(false);
    }
  };

  const editorVars = useMemo(
    () => (editor ? extractVariables(editor.body) : []),
    [editor]
  );

  const livePreviewText = useMemo(() => {
    if (!editor) return "";
    return renderLocalPreview(editor.body, editor.samples);
  }, [editor]);

  const canPublish =
    Boolean(editor) &&
    !editor.readOnly &&
    !validating &&
    !savingDraft &&
    !publishing &&
    validation.errors.length === 0;

  return (
    <div className="space-y-6" data-testid="sa-whatsapp-page">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-zinc-900 dark:text-white tracking-tight">
            WhatsApp
          </h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            Standard templates, provider rates, connected gyms, and emergency stop.
          </p>
        </div>
        <button
          type="button"
          data-testid="sa-wa-refresh"
          onClick={loadAll}
          disabled={loading}
          className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 text-sm font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw size={15} />
          <span>Refresh</span>
        </button>
      </div>

      {stopped === true && (
        <div
          data-testid="sa-wa-stopped-notice"
          role="alert"
          className="flex items-center gap-3 p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-sm font-medium"
        >
          <OctagonAlert size={18} className="shrink-0 text-rose-600 dark:text-rose-400" />
          <span>All WhatsApp sending is stopped. No gym can send messages now.</span>
        </div>
      )}

      {banner.text && (
        <div
          data-testid="sa-wa-banner"
          role={banner.type === "error" ? "alert" : "status"}
          className={`flex items-center justify-between gap-3 p-4 rounded-xl border text-sm ${
            banner.type === "success"
              ? "bg-emerald-50 dark:bg-emerald-900/20 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300"
              : "bg-rose-50 dark:bg-rose-900/20 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300"
          }`}
        >
          <div className="flex items-center gap-2.5">
            {banner.type === "success" ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
            <span>{banner.text}</span>
          </div>
          <button
            type="button"
            data-testid="sa-wa-banner-close"
            onClick={() => setBanner({ type: "", text: "" })}
            aria-label="Close notice"
            className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {loading ? (
        <div className="flex justify-center items-center min-h-[240px]">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
        </div>
      ) : (
        <>
          {/* 1. Standard Templates */}
          <section className="bg-surface-light dark:bg-surface-dark rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm overflow-hidden">
            <div className="p-5 border-b border-zinc-200 dark:border-zinc-800">
              <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
                Templates
              </h2>
              <p className="text-xs text-zinc-500 mt-0.5">
                Drafts can be edited and published. Published templates cannot be changed.
              </p>
            </div>
            {templatesLoadFailed ? (
              <div className="p-5">
                <SectionLoadError
                  message="Could not load templates."
                  retrying={retryingSection === "templates"}
                  testId="sa-wa-templates-retry"
                  onRetry={() => retrySection("templates")}
                />
              </div>
            ) : (
            <div className="md:overflow-x-auto">
              <table className="w-full text-sm block md:table" data-testid="sa-wa-templates-table">
                <thead className="hidden md:table-header-group">
                  <tr className="text-left text-xs uppercase text-zinc-500 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/40">
                    <th className="p-3">Use</th>
                    <th className="p-3">Version</th>
                    <th className="p-3">Category</th>
                    <th className="p-3">Status</th>
                    <th className="p-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="block md:table-row-group divide-y divide-zinc-100 dark:divide-zinc-800/60 md:divide-y-0">
                  {USE_META.map((meta) => {
                    const tpl = newestByUse[meta.use];
                    const isPublished = Boolean(tpl?.isPublished);
                    return (
                      <tr
                        key={meta.use}
                        data-testid={`sa-wa-tpl-row-${meta.use}`}
                        className="block p-4 space-y-2 md:p-0 md:space-y-0 md:table-row md:border-b md:border-zinc-100 md:dark:border-zinc-800/60"
                      >
                        <td className="block md:table-cell md:p-3 font-semibold text-zinc-900 dark:text-white">
                          <span>{meta.label}</span>
                          {tpl?.headerType === "IMAGE" && (
                            <span className="ml-2 px-1.5 py-0.5 text-[10px] font-bold uppercase rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                              Image
                            </span>
                          )}
                        </td>
                        <td className="inline-block mr-3 md:mr-0 md:table-cell md:p-3 font-mono text-xs" data-testid={`sa-wa-tpl-version-${meta.use}`}>
                          {tpl ? `v${tpl.version}` : "—"}
                        </td>
                        <td className="inline-block mr-3 md:mr-0 md:table-cell md:p-3 text-xs md:text-sm" data-testid={`sa-wa-tpl-category-${meta.use}`}>
                          {tpl ? tpl.category : "—"}
                        </td>
                        <td className="inline-block md:table-cell md:p-3">
                          {tpl ? (
                            <span
                              data-testid={`sa-wa-tpl-status-${meta.use}`}
                              className={`inline-flex px-2 py-0.5 rounded-full text-xs font-semibold ${
                                isPublished
                                  ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300"
                                  : "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
                              }`}
                            >
                              {isPublished ? "Published" : "Draft"}
                            </span>
                          ) : (
                            <span
                              data-testid={`sa-wa-tpl-status-${meta.use}`}
                              className="text-xs text-zinc-400"
                            >
                              None
                            </span>
                          )}
                        </td>
                        <td className="block pt-1 md:table-cell md:p-3">
                          <div className="flex flex-wrap md:justify-end gap-2">
                            {!tpl && (
                              <button
                                type="button"
                                data-testid={`sa-wa-edit-${meta.use}`}
                                onClick={() => openEditorForDraft(meta, null)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
                              >
                                <Plus size={13} />
                                <span>Create</span>
                              </button>
                            )}
                            {tpl && !isPublished && (
                              <button
                                type="button"
                                data-testid={`sa-wa-edit-${meta.use}`}
                                onClick={() => openEditorForDraft(meta, tpl)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
                              >
                                <Pencil size={13} />
                                <span>Edit</span>
                              </button>
                            )}
                            {tpl && isPublished && (
                              <>
                                <button
                                  type="button"
                                  data-testid={`sa-wa-view-${meta.use}`}
                                  onClick={() => openViewerForPublished(meta, tpl)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
                                >
                                  <Eye size={13} />
                                  <span>View</span>
                                </button>
                                <button
                                  type="button"
                                  data-testid={`sa-wa-new-version-${meta.use}`}
                                  onClick={() => openNewVersionFromPublished(meta, tpl)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg bg-primary/10 text-primary hover:bg-primary/20 cursor-pointer"
                                >
                                  <Plus size={13} />
                                  <span>New version</span>
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            )}
          </section>

          {/* 2. Rates & Stop Switch */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <section className="lg:col-span-2 bg-surface-light dark:bg-surface-dark rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm p-5 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
                    Rates
                  </h2>
                  <p className="text-xs text-zinc-500">
                    Estimated cost per message in Rs.
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="sa-wa-rates-save"
                  onClick={handleSaveRates}
                  disabled={savingRates || ratesLoadFailed || rates.length === 0}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary hover:bg-green-700 text-white text-sm font-semibold cursor-pointer disabled:opacity-50"
                >
                  <Save size={14} />
                  <span>{savingRates ? "Saving..." : "Save"}</span>
                </button>
              </div>
              {ratesLoadFailed ? (
                <SectionLoadError
                  message="Could not load rates."
                  retrying={retryingSection === "rates"}
                  testId="sa-wa-rates-retry"
                  onRetry={() => retrySection("rates")}
                />
              ) : (
              <div>
                <table className="w-full text-sm block sm:table" data-testid="sa-wa-rates-table">
                  <thead className="hidden sm:table-header-group">
                    <tr className="text-left text-xs uppercase text-zinc-500 border-b border-zinc-200 dark:border-zinc-800">
                      <th className="p-2.5">Provider</th>
                      <th className="p-2.5">Type</th>
                      <th className="p-2.5">Cost (Rs)</th>
                    </tr>
                  </thead>
                  <tbody className="block sm:table-row-group">
                    {rates.length === 0 && (
                      <tr className="block sm:table-row">
                        <td colSpan={3} className="block sm:table-cell p-4 text-center text-zinc-500">
                          No rates configured.
                        </td>
                      </tr>
                    )}
                    {rates.map((r) => (
                      <tr key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 sm:table-row border-b border-zinc-100 dark:border-zinc-800/60">
                        <td className="sm:p-2.5 font-medium text-zinc-900 dark:text-white">
                          {r.provider}
                        </td>
                        <td className="sm:p-2.5 text-zinc-700 dark:text-zinc-300">
                          {r.category}
                        </td>
                        <td className="sm:p-2.5 shrink-0">
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            aria-label={`${r.provider} ${r.category} cost`}
                            data-testid={`sa-wa-rate-${r.provider}-${r.category}`}
                            value={r.costInput}
                            onChange={(e) => handleRateChange(r.id, e.target.value)}
                            className="w-24 sm:w-28 px-2.5 sm:px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm text-zinc-900 dark:text-white"
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              )}
            </section>

            {/* Stop switch */}
            <section className="bg-surface-light dark:bg-surface-dark rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm p-5 flex flex-col justify-between gap-4">
              <div>
                <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
                  Emergency Stop
                </h2>
                <p className="text-xs text-zinc-500 mt-1">
                  Pause all WhatsApp message sends across every gym.
                </p>
              </div>
              <div className="space-y-3">
                {sendingLoadFailed && (
                  <SectionLoadError
                    message="Could not load sending state."
                    retrying={retryingSection === "sending"}
                    testId="sa-wa-sending-retry"
                    onRetry={() => retrySection("sending")}
                  />
                )}
                <p className="text-sm font-medium text-zinc-700 dark:text-zinc-300">
                  Status:{" "}
                  <span
                    data-testid="sa-wa-stop-status"
                    className={
                      sendingLoadFailed || stopped === null
                        ? "text-zinc-500 font-bold"
                        : stopped
                          ? "text-rose-600 font-bold"
                          : "text-emerald-600 font-bold"
                    }
                  >
                    {sendingLoadFailed || stopped === null
                      ? "Unknown"
                      : stopped
                        ? "Stopped"
                        : "Active"}
                  </span>
                </p>
                <button
                  type="button"
                  data-testid="sa-wa-stop-switch"
                  onClick={() => setStopConfirmOpen(true)}
                  disabled={togglingStop || sendingLoadFailed || stopped === null}
                  className={`w-full px-4 py-2.5 rounded-lg text-sm font-semibold text-white cursor-pointer disabled:opacity-50 ${
                    stopped
                      ? "bg-primary hover:bg-green-700"
                      : "bg-rose-600 hover:bg-rose-700"
                  }`}
                >
                  {stopped ? "Resume WhatsApp sending" : "Stop all WhatsApp sending"}
                </button>
              </div>
            </section>
          </div>

          {/* 3. Connected Gyms */}
          <section className="bg-surface-light dark:bg-surface-dark rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm overflow-hidden">
            <div className="p-5 border-b border-zinc-200 dark:border-zinc-800">
              <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
                Gyms
              </h2>
              <p className="text-xs text-zinc-500 mt-0.5">
                Gyms with a WhatsApp provider connection.
              </p>
            </div>
            {gymsLoadFailed ? (
              <div className="p-5">
                <SectionLoadError
                  message="Could not load gyms."
                  retrying={retryingSection === "gyms"}
                  testId="sa-wa-gyms-retry"
                  onRetry={() => retrySection("gyms")}
                />
              </div>
            ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm" data-testid="sa-wa-gyms-table">
                <thead>
                  <tr className="text-left text-xs uppercase text-zinc-500 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/40">
                    <th className="p-3">Gym</th>
                    <th className="p-3">Provider</th>
                    <th className="p-3">Status</th>
                    <th className="p-3">Last error</th>
                    <th className="p-3">Balance</th>
                    <th className="p-3">Approved templates</th>
                  </tr>
                </thead>
                <tbody>
                  {gyms.length === 0 && (
                    <tr>
                      <td colSpan={6} className="p-6 text-center text-zinc-500">
                        No gyms connected yet.
                      </td>
                    </tr>
                  )}
                  {gyms.map((g) => (
                    <tr
                      key={g.gymId}
                      data-testid={`sa-wa-gym-row-${g.gymId}`}
                      className="border-b border-zinc-100 dark:border-zinc-800/60"
                    >
                      <td className="p-3 font-medium text-zinc-900 dark:text-white">
                        {g.gymName}
                      </td>
                      <td className="p-3">{g.provider}</td>
                      <td className="p-3">
                        <span
                          data-testid={`sa-wa-gym-status-${g.gymId}`}
                          className={`inline-flex px-2 py-0.5 rounded-full text-xs font-semibold ${
                            g.status === "CONNECTED"
                              ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300"
                              : "bg-rose-100 text-rose-800 dark:bg-rose-900/30 dark:text-rose-300"
                          }`}
                        >
                          {g.status}
                        </span>
                      </td>
                      <td className="p-3 text-rose-600 dark:text-rose-400 max-w-xs truncate">
                        {g.lastError || "—"}
                      </td>
                      <td className="p-3">{formatMoney(g.balance)}</td>
                      <td className="p-3">{g.approvedTemplates}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            )}
          </section>
        </>
      )}

      {/* Template Editor Modal */}
      {editor && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={closeEditor}
        >
          <div
            role="dialog"
            aria-modal="true"
            data-testid="sa-wa-editor"
            onClick={(e) => e.stopPropagation()}
            className="bg-surface-light dark:bg-surface-dark rounded-xl border border-zinc-200 dark:border-zinc-800 w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden shadow-xl"
          >
            <div className="flex items-start justify-between gap-4 px-6 py-4 border-b border-zinc-200 dark:border-zinc-800 shrink-0">
              <div>
                <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
                  {editor.label} · v{editor.version}
                </h2>
                <p className="text-xs font-mono text-zinc-500">
                  {editor.name}
                  {editor.readOnly ? " (Published — read-only)" : ""}
                </p>
              </div>
              <button
                type="button"
                data-testid="sa-wa-editor-close"
                onClick={closeEditor}
                aria-label="Close editor"
                className="p-1.5 rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-6 space-y-5">
            {editorError && (
              <div
                role="alert"
                data-testid="sa-wa-editor-submit-error"
                className="p-3 rounded-lg bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm"
              >
                {editorError}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <label className="block text-xs font-bold uppercase text-zinc-500 space-y-1">
                <span>Category</span>
                <select
                  data-testid="sa-wa-editor-category"
                  disabled={editor.readOnly}
                  value={editor.category}
                  onChange={(e) =>
                    setEditor((prev) => (prev ? { ...prev, category: e.target.value } : prev))
                  }
                  className={inputCls}
                >
                  <option value="UTILITY">UTILITY</option>
                  <option value="MARKETING">MARKETING</option>
                </select>
              </label>

              <label className="block text-xs font-bold uppercase text-zinc-500 space-y-1">
                <span>Header</span>
                <select
                  data-testid="sa-wa-editor-header-type"
                  disabled={editor.readOnly}
                  value={editor.headerType}
                  onChange={(e) =>
                    setEditor((prev) => (prev ? { ...prev, headerType: e.target.value } : prev))
                  }
                  className={inputCls}
                >
                  <option value="NONE">Text only</option>
                  <option value="IMAGE">Image header</option>
                </select>
              </label>
            </div>

            {editor.category === "UTILITY" && (
              <p className="text-xs text-zinc-500" data-testid="sa-wa-editor-category-note">
                WhatsApp can change the category to Marketing. A marketing message costs more.
              </p>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className="space-y-3">
                <label className="block text-xs font-bold uppercase text-zinc-500 space-y-1">
                  <span>Template text</span>
                  <textarea
                    ref={bodyRef}
                    rows={5}
                    readOnly={editor.readOnly}
                    data-testid="sa-wa-editor-body"
                    value={editor.body}
                    onChange={(e) =>
                      setEditor((prev) => (prev ? { ...prev, body: e.target.value } : prev))
                    }
                    placeholder="Write template text..."
                    className={`${inputCls} font-mono`}
                  />
                </label>

                {!editor.readOnly && (
                  <div>
                    <p className="text-xs font-bold uppercase text-zinc-500 mb-1.5">
                      Insert variable
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {ALLOWED_VARIABLES.map((v) => (
                        <button
                          key={v}
                          type="button"
                          data-testid={`sa-wa-var-${v}`}
                          onClick={() => insertVariable(v)}
                          className="px-2 py-1 text-xs font-mono rounded-md bg-primary/10 text-primary hover:bg-primary/20 cursor-pointer"
                        >
                          {`{${v}}`}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {editorVars.length > 0 && (
                  <div className="space-y-2 pt-1">
                    <p className="text-xs font-bold uppercase text-zinc-500">
                      Sample values
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {editorVars.map((v) => (
                        <label key={v} className="block text-xs text-zinc-600 dark:text-zinc-300 space-y-1">
                          <span className="font-mono">{v}</span>
                          <input
                            type="text"
                            readOnly={editor.readOnly}
                            data-testid={`sa-wa-sample-${v}`}
                            value={editor.samples?.[v] ?? ""}
                            onChange={(e) => {
                              const val = e.target.value;
                              setEditor((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      samples: { ...(prev.samples || {}), [v]: val },
                                    }
                                  : prev
                              );
                            }}
                            placeholder={`Sample ${v}`}
                            className={inputCls}
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="space-y-3">
                <div>
                  <p className="text-xs font-bold uppercase text-zinc-500 mb-1">
                    WhatsApp preview
                  </p>
                  <div
                    data-testid="sa-wa-editor-preview"
                    className="bg-[#DCF8C6] dark:bg-[#005C4B] rounded-xl p-4 min-h-[140px] text-sm text-zinc-900 dark:text-white whitespace-pre-wrap shadow-inner space-y-2"
                  >
                    {editor.headerType === "IMAGE" && (
                      <div className="px-2.5 py-1.5 rounded bg-black/10 dark:bg-white/10 text-xs font-semibold">
                        Bill image attached
                      </div>
                    )}
                    <div>{livePreviewText || "Preview appears here."}</div>
                  </div>
                </div>

                {!editor.readOnly && (
                  <div className="space-y-2">
                    {validating && (
                      <p className="text-xs text-zinc-400" data-testid="sa-wa-validating">
                        Checking template...
                      </p>
                    )}

                    {validation.errors.length > 0 && (
                      <div
                        data-testid="sa-wa-editor-errors"
                        role="alert"
                        className="p-3 rounded-lg bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs space-y-1"
                      >
                        {validation.errors.map((errMsg, i) => (
                          <p key={i}>{errMsg}</p>
                        ))}
                      </div>
                    )}

                    {validation.warnings.length > 0 && (
                      <div
                        data-testid="sa-wa-editor-warnings"
                        className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-xs space-y-1"
                      >
                        {validation.warnings.map((warnMsg, i) => (
                          <p key={i}>{warnMsg}</p>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            </div>

            <div className="flex flex-wrap justify-end gap-2 px-6 py-4 border-t border-zinc-200 dark:border-zinc-800 shrink-0">
              <button
                type="button"
                data-testid="sa-wa-editor-cancel"
                onClick={closeEditor}
                className="px-4 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-700 cursor-pointer"
              >
                {editor.readOnly ? "Close" : "Cancel"}
              </button>
              {editor.readOnly ? (
                <button
                  type="button"
                  data-testid="sa-wa-editor-make-new-version"
                  onClick={() => {
                    const meta = USE_META.find((m) => m.use === editor.use) || {
                      use: editor.use,
                      label: editor.label,
                      defaultHeaderType: editor.headerType,
                    };
                    openNewVersionFromPublished(meta, editor);
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-sm rounded-lg bg-primary text-white font-semibold cursor-pointer"
                >
                  <Plus size={14} />
                  <span>New version</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    data-testid="sa-wa-editor-save"
                    disabled={savingDraft || publishing}
                    onClick={handleSaveDraft}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-sm rounded-lg border border-zinc-300 dark:border-zinc-700 font-semibold disabled:opacity-50 cursor-pointer"
                  >
                    <Save size={14} />
                    <span>{savingDraft ? "Saving..." : "Save draft"}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="sa-wa-editor-publish"
                    disabled={!canPublish}
                    onClick={() => setPublishConfirmOpen(true)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-sm rounded-lg bg-primary text-white font-semibold disabled:opacity-50 cursor-pointer"
                  >
                    <Send size={14} />
                    <span>{publishing ? "Publishing..." : "Publish"}</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Publish Confirmation Modal */}
      {publishConfirmOpen && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
          onClick={() => !publishing && setPublishConfirmOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            data-testid="sa-wa-publish-confirm-modal"
            onClick={(e) => e.stopPropagation()}
            className="bg-surface-light dark:bg-surface-dark rounded-xl border border-zinc-200 dark:border-zinc-800 w-full max-w-sm p-6 space-y-4 shadow-xl"
          >
            <h3 className="text-lg font-bold text-zinc-900 dark:text-white">
              Publish template?
            </h3>
            <p className="text-sm text-zinc-600 dark:text-zinc-300">
              Gym owners can then send this template for verification. You cannot edit it after this.
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                data-testid="sa-wa-publish-cancel"
                disabled={publishing}
                onClick={() => setPublishConfirmOpen(false)}
                className="px-4 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-700 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="sa-wa-publish-confirm"
                disabled={publishing}
                onClick={handlePublishConfirm}
                className="px-4 py-2 text-sm rounded-lg bg-primary text-white font-semibold disabled:opacity-50 cursor-pointer"
              >
                {publishing ? "Publishing..." : "Publish"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Stop Switch Confirmation Modal */}
      {stopConfirmOpen && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
          onClick={() => !togglingStop && setStopConfirmOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            data-testid="sa-wa-stop-confirm-modal"
            onClick={(e) => e.stopPropagation()}
            className="bg-surface-light dark:bg-surface-dark rounded-xl border border-zinc-200 dark:border-zinc-800 w-full max-w-sm p-6 space-y-4 shadow-xl"
          >
            <h3 className="text-lg font-bold text-zinc-900 dark:text-white">
              {stopped ? "Resume WhatsApp sending?" : "Stop all WhatsApp sending?"}
            </h3>
            <p className="text-sm text-zinc-600 dark:text-zinc-300">
              {stopped
                ? "Gyms will be able to send WhatsApp messages again."
                : "No gym can send WhatsApp messages until you turn this off."}
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                data-testid="sa-wa-stop-cancel"
                disabled={togglingStop}
                onClick={() => setStopConfirmOpen(false)}
                className="px-4 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-700 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="sa-wa-stop-confirm"
                disabled={togglingStop}
                onClick={handleToggleSending}
                className={`px-4 py-2 text-sm rounded-lg text-white font-semibold disabled:opacity-50 cursor-pointer ${
                  stopped ? "bg-primary hover:bg-green-700" : "bg-rose-600 hover:bg-rose-700"
                }`}
              >
                {togglingStop ? "Saving..." : stopped ? "Resume" : "Stop sending"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
