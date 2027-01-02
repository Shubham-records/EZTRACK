"use client";
import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { api } from '@/lib/api';
import { inputStyle, labelStyle } from '../utils/formHelpers';

const NAME_PATTERN = '^[A-Za-z\\s]{2,50}$';

function normalizeName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function toLocalPhone(phone) {
  if (!phone) return '';
  const text = String(phone).trim();
  if (/^\+91\d{10}$/.test(text)) return text.slice(3);
  if (/^\d{10}$/.test(text)) return text;
  return '';
}

function normalizePhone(phone) {
  if (!phone) return '';
  const text = String(phone).trim();
  if (/^\+91\d{10}$/.test(text)) return text;
  if (/^\d{10}$/.test(text)) return `+91${text}`;
  return text;
}

function formatRupees(value) {
  const num = Math.round((Number(value) || 0) * 100) / 100;
  return num.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

function formatDueText(due) {
  const num = Number(due) || 0;
  if (num > 0) return `Due ₹${formatRupees(num)}`;
  if (num < 0) return `Advance ₹${formatRupees(Math.abs(num))}`;
  return '';
}

/**
 * Manage customer search, selection, and duplicate checks on ProteinBilling.
 */
export function useCustomerPicker({ customerName, customerWhatsapp, onFieldsChange }) {
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [nameResults, setNameResults] = useState([]);
  const [phoneResults, setPhoneResults] = useState([]);
  const [isListOpen, setIsListOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [dismissedChoice, setDismissedChoice] = useState(false);
  const [lastSelectedName, setLastSelectedName] = useState(null);

  const nameTimerRef = useRef(null);
  const nameReqIdRef = useRef(0);
  const phoneReqIdRef = useRef(0);
  const nameInputRef = useRef(null);
  const onFieldsChangeRef = useRef(onFieldsChange);
  onFieldsChangeRef.current = onFieldsChange;

  useEffect(() => {
    return () => {
      if (nameTimerRef.current) clearTimeout(nameTimerRef.current);
    };
  }, []);

  const clearNameTimer = () => {
    if (nameTimerRef.current) {
      clearTimeout(nameTimerRef.current);
      nameTimerRef.current = null;
    }
  };

  const runNameSearch = useCallback(async (queryText) => {
    const reqId = ++nameReqIdRef.current;
    try {
      const res = await api.get(`/api/khata/customer-search?q=${encodeURIComponent(queryText)}`);
      if (nameReqIdRef.current !== reqId) return;
      if (!res.ok) return;
      const rows = Array.isArray(res.data?.data) ? res.data.data : [];
      setNameResults(rows);
      setActiveIndex(-1);
      const isNameFocused = typeof document !== 'undefined' && document.activeElement === nameInputRef.current;
      setIsListOpen(rows.length > 0 && isNameFocused);
    } catch {
      // Search errors must never block billing.
    }
  }, []);

  const runPhoneSearch = useCallback(async (digits) => {
    const reqId = ++phoneReqIdRef.current;
    try {
      const res = await api.get(`/api/khata/customer-search?q=${encodeURIComponent(digits)}`);
      if (phoneReqIdRef.current !== reqId) return;
      if (!res.ok) return;
      const rows = Array.isArray(res.data?.data) ? res.data.data : [];
      setPhoneResults(rows);
    } catch {
      // Search errors must never block billing.
    }
  }, []);

  const handleNameChange = useCallback((value) => {
    onFieldsChangeRef.current({ customerName: value });
    setSelectedCustomer(null);
    setDismissedChoice(false);
    // Enter must not select a row of the earlier text.
    setActiveIndex(-1);
    clearNameTimer();
    ++nameReqIdRef.current;

    const trimmed = String(value || '').trim();
    if (trimmed.length < 2 || trimmed.length > 50) {
      setNameResults([]);
      setIsListOpen(false);
      setActiveIndex(-1);
      return;
    }

    nameTimerRef.current = setTimeout(() => {
      runNameSearch(trimmed);
    }, 500);
  }, [runNameSearch]);

  const handlePhoneChange = useCallback((value) => {
    onFieldsChangeRef.current({ customerWhatsapp: value });
    setSelectedCustomer(null);
    setDismissedChoice(false);
    ++phoneReqIdRef.current;

    const trimmed = String(value || '').trim();
    if (/^\d{10}$/.test(trimmed)) {
      setPhoneResults([]);
      runPhoneSearch(trimmed);
    } else {
      setPhoneResults([]);
    }
  }, [runPhoneSearch]);

  const selectCustomer = useCallback((customer, options = {}) => {
    clearNameTimer();
    ++nameReqIdRef.current;
    setSelectedCustomer(customer);
    setLastSelectedName(customer.name);
    setIsListOpen(false);
    setActiveIndex(-1);
    setDismissedChoice(false);
    if (options.keepTypedPhone) {
      onFieldsChangeRef.current({ customerName: customer.name });
    } else {
      onFieldsChangeRef.current({
        customerName: customer.name,
        customerWhatsapp: toLocalPhone(customer.phone),
      });
    }
  }, []);

  const dismissChoice = useCallback(() => {
    setDismissedChoice(true);
  }, []);

  const closeList = useCallback(() => {
    setIsListOpen(false);
    setActiveIndex(-1);
  }, []);

  const reset = useCallback(() => {
    clearNameTimer();
    ++nameReqIdRef.current;
    ++phoneReqIdRef.current;
    setSelectedCustomer(null);
    setLastSelectedName(null);
    setNameResults([]);
    setPhoneResults([]);
    setIsListOpen(false);
    setActiveIndex(-1);
    setDismissedChoice(false);
  }, []);

  const knownCustomers = useMemo(() => {
    const map = new Map();
    for (const row of [...nameResults, ...phoneResults]) {
      const key = `${normalizeName(row.name)}|${normalizePhone(row.phone)}|${row.khataCustomerId || ''}`;
      if (!map.has(key)) map.set(key, row);
    }
    return Array.from(map.values());
  }, [nameResults, phoneResults]);

  const normName = normalizeName(customerName);
  const trimmedPhone = String(customerWhatsapp || '').trim();
  const isFullPhone = /^\d{10}$/.test(trimmedPhone);
  const normPhone = trimmedPhone ? normalizePhone(trimmedPhone) : '';

  const exactMatch = useMemo(() => {
    if (selectedCustomer || !normName) return null;
    if (isFullPhone) {
      return knownCustomers.find(
        (c) => normalizeName(c.name) === normName && normalizePhone(c.phone) === normPhone
      ) || null;
    }
    if (trimmedPhone === '') {
      // With two or more saved customers of this name, staff must select one.
      const matches = knownCustomers.filter(
        (c) => normalizeName(c.name) === normName && !c.phone
      );
      return matches.length === 1 ? matches[0] : null;
    }
    return null;
  }, [selectedCustomer, normName, isFullPhone, normPhone, trimmedPhone, knownCustomers]);

  const effectiveCustomer = selectedCustomer || exactMatch || null;
  const isSelected = Boolean(effectiveCustomer);
  const khataCustomerId = effectiveCustomer?.khataCustomerId || null;

  const phoneConflictMatches = useMemo(() => {
    if (effectiveCustomer || dismissedChoice || !isFullPhone) return [];
    return phoneResults.filter(
      (c) => normalizePhone(c.phone) === normPhone && normalizeName(c.name) !== normName
    );
  }, [effectiveCustomer, dismissedChoice, isFullPhone, phoneResults, normPhone, normName]);

  const noPhoneKhataMatches = useMemo(() => {
    if (effectiveCustomer || dismissedChoice || phoneConflictMatches.length > 0) return [];
    if (normName.length < 2 || !isFullPhone) return [];
    return nameResults.filter(
      (c) => Boolean(c.khataCustomerId) && !c.phone && normalizeName(c.name) === normName
    );
  }, [effectiveCustomer, dismissedChoice, phoneConflictMatches.length, normName, isFullPhone, nameResults]);

  const hasPendingChoice = phoneConflictMatches.length > 0 || noPhoneKhataMatches.length > 0;
  // A saved name can have characters that the pattern refuses.
  const isSavedName = isSelected || (lastSelectedName !== null && customerName === lastSelectedName);

  return {
    nameInputRef,
    nameResults,
    isListOpen,
    activeIndex,
    setActiveIndex,
    effectiveCustomer,
    isSelected,
    isSavedName,
    khataCustomerId,
    phoneConflictMatches,
    noPhoneKhataMatches,
    hasPendingChoice,
    handleNameChange,
    handlePhoneChange,
    selectCustomer,
    dismissChoice,
    closeList,
    reset,
  };
}

/**
 * Render customer name search, phone lookup, status, and duplicate choice prompts.
 */
export default function CustomerPicker({ picker, customerName, customerWhatsapp }) {
  const containerRef = useRef(null);
  const {
    nameInputRef,
    nameResults,
    isListOpen,
    activeIndex,
    setActiveIndex,
    effectiveCustomer,
    isSelected,
    isSavedName,
    phoneConflictMatches,
    noPhoneKhataMatches,
    handleNameChange,
    handlePhoneChange,
    selectCustomer,
    dismissChoice,
    closeList,
  } = picker;

  useEffect(() => {
    if (!isListOpen) return undefined;
    const handlePointerDown = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        closeList();
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [isListOpen, closeList]);

  const handleNameKeyDown = (e) => {
    if (!isListOpen || nameResults.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % nameResults.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (prev <= 0 ? nameResults.length - 1 : prev - 1));
    } else if (e.key === 'Enter') {
      // Do not submit the bill while the customer list is open.
      e.preventDefault();
      const target = activeIndex >= 0 ? nameResults[activeIndex] : null;
      if (target) selectCustomer(target);
      else closeList();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeList();
    }
  };

  const hasTyped = Boolean(String(customerName || '').trim() || String(customerWhatsapp || '').trim());
  const dueText = effectiveCustomer ? formatDueText(effectiveCustomer.due) : '';

  return (
    <div className="mb-6 space-y-2">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div ref={containerRef} className="relative">
          <label className={labelStyle}>Customer Name <span className="text-rose-500">*</span></label>
          <input
            ref={nameInputRef}
            type="text"
            name="customerName"
            data-testid="protein-customer-name"
            value={customerName}
            onChange={(e) => handleNameChange(e.target.value)}
            onKeyDown={handleNameKeyDown}
            placeholder="Customer name"
            className={inputStyle}
            required
            pattern={isSavedName ? undefined : NAME_PATTERN}
            title={isSavedName ? undefined : 'Name must contain between 2 and 50 letters'}
            maxLength={isSavedName ? undefined : 50}
            aria-autocomplete="list"
            aria-expanded={isListOpen}
            aria-controls={isListOpen ? 'customer-search-list' : undefined}
          />

          {isListOpen && nameResults.length > 0 && (
            <div
              id="customer-search-list"
              role="listbox"
              data-testid="customer-search-list"
              className="absolute z-30 w-full mt-1 bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-xl shadow-xl max-h-64 overflow-y-auto stitch-scrollbar"
            >
              {nameResults.map((c, idx) => {
                const optionDue = formatDueText(c.due);
                const active = idx === activeIndex;
                return (
                  <button
                    key={`${c.source}-${c.khataCustomerId || c.memberId || idx}-${c.name}-${c.phone || 'none'}`}
                    type="button"
                    role="option"
                    aria-selected={active}
                    data-testid="customer-search-option"
                    onClick={() => selectCustomer(c)}
                    className={`w-full p-3 text-left border-b border-zinc-100 dark:border-zinc-700 last:border-b-0 flex items-center justify-between gap-3 transition-colors ${
                      active ? 'bg-zinc-100 dark:bg-zinc-700/70' : 'hover:bg-zinc-50 dark:hover:bg-zinc-700/50'
                    }`}
                  >
                    <div className="flex-1 min-w-0">
                      <span className="block font-semibold text-sm text-zinc-900 dark:text-white truncate">{c.name}</span>
                      <span className="block text-xs text-zinc-500 dark:text-zinc-400 mt-0.5 truncate">
                        {c.phone || 'No phone'}
                      </span>
                    </div>
                    {optionDue && (
                      <div className="text-right flex-shrink-0">
                        <span className={`text-xs font-bold ${Number(c.due) > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                          {optionDue}
                        </span>
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div>
          <label className={labelStyle}>WhatsApp Number</label>
          <input
            type="tel"
            name="customerWhatsapp"
            data-testid="protein-customer-phone"
            value={customerWhatsapp}
            onChange={(e) => handlePhoneChange(e.target.value)}
            placeholder="WhatsApp number"
            className={inputStyle}
            pattern="[0-9]{10}"
            title="WhatsApp must be exactly 10 digits"
            maxLength="10"
          />
        </div>
      </div>

      {hasTyped && (
        <p data-testid="customer-status" className="text-xs font-medium">
          {isSelected ? (
            <span className="text-emerald-600 dark:text-emerald-400">
              Existing customer{dueText ? ` · ${dueText}` : ''}
            </span>
          ) : (
            <span className="text-zinc-500 dark:text-zinc-400">New customer</span>
          )}
        </p>
      )}

      {phoneConflictMatches.length > 0 && (
        <div
          data-testid="customer-choice-box"
          className="p-3 rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/30 text-sm text-zinc-800 dark:text-zinc-200 space-y-2"
        >
          {phoneConflictMatches.length === 1 ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs sm:text-sm">
                This number is saved for <span className="font-semibold">{phoneConflictMatches[0].name}</span> (due ₹{formatRupees(phoneConflictMatches[0].due)}).
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="customer-choice-same"
                  onClick={() => selectCustomer(phoneConflictMatches[0])}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-primary text-white hover:bg-teal-700 transition-colors"
                >
                  Same person
                </button>
                <button
                  type="button"
                  data-testid="customer-choice-new"
                  onClick={dismissChoice}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-700 transition-colors"
                >
                  New customer
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                This number is saved for:
              </p>
              <div className="space-y-1.5">
                {phoneConflictMatches.map((c, idx) => (
                  <div
                    key={`${c.source}-${c.khataCustomerId || c.memberId || idx}-${c.name}`}
                    className="flex flex-wrap items-center justify-between gap-2"
                  >
                    <span className="text-xs sm:text-sm">
                      <span className="font-semibold">{c.name}</span> (due ₹{formatRupees(c.due)})
                    </span>
                    <button
                      type="button"
                      data-testid="customer-choice-same"
                      onClick={() => selectCustomer(c)}
                      className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-primary text-white hover:bg-teal-700 transition-colors"
                    >
                      Same person
                    </button>
                  </div>
                ))}
              </div>
              <div className="pt-1">
                <button
                  type="button"
                  data-testid="customer-choice-new"
                  onClick={dismissChoice}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-700 transition-colors"
                >
                  New customer
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {noPhoneKhataMatches.length > 0 && (
        <div
          data-testid="customer-choice-box"
          className="p-3 rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/30 text-sm text-zinc-800 dark:text-zinc-200 flex flex-wrap items-center justify-between gap-2"
        >
          <p className="text-xs sm:text-sm">
            <span className="font-semibold">{noPhoneKhataMatches[0].name}</span> is saved with no number.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {noPhoneKhataMatches.map((c) => (
              <button
                key={c.khataCustomerId}
                type="button"
                data-testid="customer-choice-same"
                onClick={() => selectCustomer(c, { keepTypedPhone: true })}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-primary text-white hover:bg-teal-700 transition-colors"
              >
                Same person, add this number{noPhoneKhataMatches.length > 1 ? ` (due ₹${formatRupees(c.due)})` : ''}
              </button>
            ))}
            <button
              type="button"
              data-testid="customer-choice-new"
              onClick={dismissChoice}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-700 transition-colors"
            >
              New customer
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
