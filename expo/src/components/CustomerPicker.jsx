import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { api } from '../services/api';
import { useTheme } from '../context/ThemeContext';
import { colors } from '../theme/colors';
import Input from './Input';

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
 * Manage customer search, selection, and duplicate checks on supplement billing.
 */
export function useCustomerPicker({ customerName, customerWhatsapp, onFieldsChange }) {
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [nameResults, setNameResults] = useState([]);
  const [phoneResults, setPhoneResults] = useState([]);
  const [isListOpen, setIsListOpen] = useState(false);
  const [dismissedChoice, setDismissedChoice] = useState(false);
  const [lastSelectedName, setLastSelectedName] = useState(null);

  const nameTimerRef = useRef(null);
  const nameReqIdRef = useRef(0);
  const phoneReqIdRef = useRef(0);
  const canShowListRef = useRef(false);
  const onFieldsChangeRef = useRef(onFieldsChange);
  onFieldsChangeRef.current = onFieldsChange;

  useEffect(() => {
    return () => {
      if (nameTimerRef.current) clearTimeout(nameTimerRef.current);
    };
  }, []);

  const clearNameTimer = useCallback(() => {
    if (nameTimerRef.current) {
      clearTimeout(nameTimerRef.current);
      nameTimerRef.current = null;
    }
  }, []);

  const runNameSearch = useCallback(async (queryText) => {
    const reqId = ++nameReqIdRef.current;
    try {
      const res = await api.get(
        `/api/khata/customer-search?q=${encodeURIComponent(queryText)}`
      );
      if (nameReqIdRef.current !== reqId) return;
      if (!res?.ok) return;
      const rows = Array.isArray(res.data?.data) ? res.data.data : [];
      setNameResults(rows);
      setIsListOpen(rows.length > 0 && canShowListRef.current);
    } catch {
      // Search errors do not stop billing.
    }
  }, []);

  const runPhoneSearch = useCallback(async (digits) => {
    const reqId = ++phoneReqIdRef.current;
    try {
      const res = await api.get(
        `/api/khata/customer-search?q=${encodeURIComponent(digits)}`
      );
      if (phoneReqIdRef.current !== reqId) return;
      if (!res?.ok) return;
      const rows = Array.isArray(res.data?.data) ? res.data.data : [];
      setPhoneResults(rows);
    } catch {
      // Search errors do not stop billing.
    }
  }, []);

  const handleNameChange = useCallback(
    (value) => {
      const nextValue = String(value ?? '');
      onFieldsChangeRef.current({ customerName: nextValue });
      setSelectedCustomer(null);
      setDismissedChoice(false);
      clearNameTimer();
      ++nameReqIdRef.current;

      const trimmed = nextValue.trim();
      if (trimmed.length < 2 || trimmed.length > 50) {
        canShowListRef.current = false;
        setNameResults([]);
        setIsListOpen(false);
        return;
      }

      canShowListRef.current = true;
      nameTimerRef.current = setTimeout(() => {
        runNameSearch(trimmed);
      }, 500);
    },
    [clearNameTimer, runNameSearch]
  );

  const handlePhoneChange = useCallback(
    (value) => {
      const nextValue = String(value ?? '').slice(0, 10);
      onFieldsChangeRef.current({ customerWhatsapp: nextValue });
      setSelectedCustomer(null);
      setDismissedChoice(false);
      ++phoneReqIdRef.current;

      const trimmed = nextValue.trim();
      if (/^\d{10}$/.test(trimmed)) {
        setPhoneResults([]);
        runPhoneSearch(trimmed);
      } else {
        setPhoneResults([]);
      }
    },
    [runPhoneSearch]
  );

  const handleNameFocus = useCallback(() => {
    canShowListRef.current = true;
  }, []);

  const handlePhoneFocus = useCallback(() => {
    canShowListRef.current = false;
    setIsListOpen(false);
  }, []);

  const selectCustomer = useCallback(
    (customer, options = {}) => {
      clearNameTimer();
      ++nameReqIdRef.current;
      canShowListRef.current = false;
      setSelectedCustomer(customer);
      setLastSelectedName(customer.name);
      setIsListOpen(false);
      setDismissedChoice(false);
      if (options.keepTypedPhone) {
        onFieldsChangeRef.current({ customerName: customer.name });
      } else {
        onFieldsChangeRef.current({
          customerName: customer.name,
          customerWhatsapp: toLocalPhone(customer.phone),
        });
      }
    },
    [clearNameTimer]
  );

  const dismissChoice = useCallback(() => {
    setDismissedChoice(true);
  }, []);

  const closeList = useCallback(() => {
    canShowListRef.current = false;
    setIsListOpen(false);
  }, []);

  const reset = useCallback(() => {
    clearNameTimer();
    ++nameReqIdRef.current;
    ++phoneReqIdRef.current;
    canShowListRef.current = false;
    setSelectedCustomer(null);
    setLastSelectedName(null);
    setNameResults([]);
    setPhoneResults([]);
    setIsListOpen(false);
    setDismissedChoice(false);
  }, [clearNameTimer]);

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
      return (
        knownCustomers.find(
          (c) => normalizeName(c.name) === normName && normalizePhone(c.phone) === normPhone
        ) || null
      );
    }
    if (trimmedPhone === '') {
      // Staff must select one row when two saved customers share this name.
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
  // A saved name can contain characters that NAME_REGEX blocks.
  const isSavedName = isSelected || (lastSelectedName !== null && customerName === lastSelectedName);
  const visibleNameResults = useMemo(() => nameResults.slice(0, 5), [nameResults]);

  return {
    visibleNameResults,
    isListOpen,
    effectiveCustomer,
    isSelected,
    isSavedName,
    khataCustomerId,
    phoneConflictMatches,
    noPhoneKhataMatches,
    hasPendingChoice,
    handleNameChange,
    handlePhoneChange,
    handleNameFocus,
    handlePhoneFocus,
    selectCustomer,
    dismissChoice,
    closeList,
    reset,
  };
}

/**
 * Render customer name and phone inputs, search results, status, and choice prompts.
 */
export default function CustomerPicker({
  picker,
  customerName,
  customerWhatsapp,
  nameError,
  whatsappError,
  registerField,
}) {
  const { theme } = useTheme();
  const {
    visibleNameResults,
    isListOpen,
    effectiveCustomer,
    isSelected,
    isSavedName,
    phoneConflictMatches,
    noPhoneKhataMatches,
    handleNameChange,
    handlePhoneChange,
    handleNameFocus,
    handlePhoneFocus,
    selectCustomer,
    dismissChoice,
    closeList,
  } = picker;

  const hasTyped = Boolean(String(customerName || '').trim() || String(customerWhatsapp || '').trim());
  const dueText = effectiveCustomer ? formatDueText(effectiveCustomer.due) : '';

  const choiceBg = theme.isDark ? 'rgba(245, 158, 11, 0.12)' : 'rgba(245, 158, 11, 0.10)';
  const choiceBorder = theme.isDark ? 'rgba(245, 158, 11, 0.45)' : 'rgba(245, 158, 11, 0.55)';

  return (
    <View style={styles.wrapper}>
      <View style={styles.twoCol}>
        <View
          ref={registerField?.('customerName')}
          collapsable={false}
          style={{ flex: 1, marginRight: 8 }}
        >
          <Input
            testID="supplement-customer-name-input"
            label="Customer Name"
            placeholder="Buyer's name"
            value={customerName}
            onChangeText={handleNameChange}
            onFocus={handleNameFocus}
            maxLength={isSavedName ? undefined : 50}
            error={nameError}
            errorTestID="error-customer-name"
            containerStyle={{ marginBottom: 8 }}
            required
          />
        </View>
        <View ref={registerField?.('customerWhatsapp')} collapsable={false} style={{ flex: 1 }}>
          <Input
            testID="supplement-whatsapp-input"
            label="WhatsApp Number"
            placeholder="10-digit number"
            keyboardType="phone-pad"
            value={customerWhatsapp}
            onChangeText={handlePhoneChange}
            onFocus={handlePhoneFocus}
            maxLength={10}
            error={whatsappError}
            errorTestID="error-customer-whatsapp"
            containerStyle={{ marginBottom: 8 }}
          />
        </View>
      </View>

      {isListOpen && visibleNameResults.length > 0 && (
        <View
          testID="customer-search-list"
          style={[
            styles.listBox,
            {
              backgroundColor: theme.colors.surfaceElevated,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <View style={[styles.listHeader, { borderBottomColor: theme.colors.border }]}>
            <Text style={[styles.listHeaderTitle, { color: theme.colors.textDim }]}>
              MATCHING CUSTOMERS
            </Text>
            <TouchableOpacity
              testID="customer-search-close"
              onPress={closeList}
              style={styles.closeBtn}
              accessibilityRole="button"
              accessibilityLabel="Close customer search list"
            >
              <Ionicons name="close" size={18} color={theme.colors.textDim} />
            </TouchableOpacity>
          </View>

          {visibleNameResults.map((c, idx) => {
            const optionDue = formatDueText(c.due);
            const isLast = idx === visibleNameResults.length - 1;
            return (
              <TouchableOpacity
                key={`${c.source}-${c.khataCustomerId || c.memberId || idx}-${c.name}-${c.phone || 'none'}`}
                testID={`customer-search-option-${idx}`}
                onPress={() => selectCustomer(c)}
                activeOpacity={0.75}
                style={[
                  styles.optionRow,
                  !isLast && { borderBottomWidth: 1, borderBottomColor: theme.colors.border },
                ]}
              >
                <View style={{ flex: 1, marginRight: 8 }}>
                  <Text style={[styles.optionName, { color: theme.colors.text }]} numberOfLines={1}>
                    {c.name}
                  </Text>
                  <Text style={[styles.optionPhone, { color: theme.colors.textDim }]} numberOfLines={1}>
                    {c.phone || 'No phone'}
                  </Text>
                </View>
                {!!optionDue && (
                  <Text
                    style={[
                      styles.optionDue,
                      { color: Number(c.due) > 0 ? colors.danger : colors.success },
                    ]}
                  >
                    {optionDue}
                  </Text>
                )}
              </TouchableOpacity>
            );
          })}
        </View>
      )}

      {hasTyped && (
        <Text
          testID="customer-status"
          style={[
            styles.statusText,
            { color: isSelected ? colors.success : theme.colors.textDim },
          ]}
        >
          {isSelected
            ? `Existing customer${dueText ? ` · ${dueText}` : ''}`
            : 'New customer'}
        </Text>
      )}

      {phoneConflictMatches.length > 0 && (
        <View
          testID="customer-choice-box"
          style={[styles.choiceBox, { backgroundColor: choiceBg, borderColor: choiceBorder }]}
        >
          {phoneConflictMatches.length === 1 ? (
            <>
              <Text style={[styles.choiceText, { color: theme.colors.text }]}>
                This number is saved for{' '}
                <Text style={styles.choiceBold}>{phoneConflictMatches[0].name}</Text> (due ₹
                {formatRupees(phoneConflictMatches[0].due)}).
              </Text>
              <View style={styles.choiceBtnRow}>
                <TouchableOpacity
                  testID="customer-choice-same-0"
                  onPress={() => selectCustomer(phoneConflictMatches[0])}
                  activeOpacity={0.75}
                  style={[styles.choiceBtnPrimary, { backgroundColor: colors.primary }]}
                >
                  <Text style={styles.choiceBtnPrimaryText}>Same person</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  testID="customer-choice-new"
                  onPress={dismissChoice}
                  activeOpacity={0.75}
                  style={[
                    styles.choiceBtnSecondary,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text style={[styles.choiceBtnSecondaryText, { color: theme.colors.text }]}>
                    New customer
                  </Text>
                </TouchableOpacity>
              </View>
            </>
          ) : (
            <>
              <Text style={[styles.choiceHeaderText, { color: theme.colors.textMuted }]}>
                This number is saved for:
              </Text>
              <View style={styles.choiceList}>
                {phoneConflictMatches.map((c, idx) => (
                  <View
                    key={`${c.source}-${c.khataCustomerId || c.memberId || idx}-${c.name}`}
                    style={styles.choiceMultiRow}
                  >
                    <Text style={[styles.choiceText, { color: theme.colors.text, flex: 1 }]}>
                      <Text style={styles.choiceBold}>{c.name}</Text> (due ₹{formatRupees(c.due)})
                    </Text>
                    <TouchableOpacity
                      testID={`customer-choice-same-${idx}`}
                      onPress={() => selectCustomer(c)}
                      activeOpacity={0.75}
                      style={[styles.choiceBtnPrimary, { backgroundColor: colors.primary }]}
                    >
                      <Text style={styles.choiceBtnPrimaryText}>Same person</Text>
                    </TouchableOpacity>
                  </View>
                ))}
              </View>
              <View style={styles.choiceBtnRow}>
                <TouchableOpacity
                  testID="customer-choice-new"
                  onPress={dismissChoice}
                  activeOpacity={0.75}
                  style={[
                    styles.choiceBtnSecondary,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text style={[styles.choiceBtnSecondaryText, { color: theme.colors.text }]}>
                    New customer
                  </Text>
                </TouchableOpacity>
              </View>
            </>
          )}
        </View>
      )}

      {noPhoneKhataMatches.length > 0 && (
        <View
          testID="customer-choice-box"
          style={[styles.choiceBox, { backgroundColor: choiceBg, borderColor: choiceBorder }]}
        >
          <Text style={[styles.choiceText, { color: theme.colors.text }]}>
            <Text style={styles.choiceBold}>{noPhoneKhataMatches[0].name}</Text> is saved with no
            number.
          </Text>
          <View style={styles.choiceBtnRow}>
            {noPhoneKhataMatches.map((c, idx) => (
              <TouchableOpacity
                key={c.khataCustomerId}
                testID={`customer-choice-same-${idx}`}
                onPress={() => selectCustomer(c, { keepTypedPhone: true })}
                activeOpacity={0.75}
                style={[styles.choiceBtnPrimary, { backgroundColor: colors.primary }]}
              >
                <Text style={styles.choiceBtnPrimaryText}>
                  Same person, add this number
                  {noPhoneKhataMatches.length > 1 ? ` (due ₹${formatRupees(c.due)})` : ''}
                </Text>
              </TouchableOpacity>
            ))}
            <TouchableOpacity
              testID="customer-choice-new"
              onPress={dismissChoice}
              activeOpacity={0.75}
              style={[
                styles.choiceBtnSecondary,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.choiceBtnSecondaryText, { color: theme.colors.text }]}>
                New customer
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    marginBottom: 12,
  },
  twoCol: {
    flexDirection: 'row',
  },
  listBox: {
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden',
    marginBottom: 8,
  },
  listHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 12,
    borderBottomWidth: 1,
    minHeight: 44,
  },
  listHeaderTitle: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.7,
  },
  closeBtn: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: 48,
  },
  optionName: {
    fontSize: 14,
    fontWeight: '600',
  },
  optionPhone: {
    fontSize: 12,
    marginTop: 2,
  },
  optionDue: {
    fontSize: 12,
    fontWeight: '700',
  },
  statusText: {
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 6,
  },
  choiceBox: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    marginTop: 4,
    gap: 10,
  },
  choiceHeaderText: {
    fontSize: 12,
    fontWeight: '700',
  },
  choiceText: {
    fontSize: 13,
    lineHeight: 18,
  },
  choiceBold: {
    fontWeight: '700',
  },
  choiceList: {
    gap: 8,
  },
  choiceMultiRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  choiceBtnRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  choiceBtnPrimary: {
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  choiceBtnPrimaryText: {
    color: '#ffffff',
    fontSize: 12,
    fontWeight: '700',
  },
  choiceBtnSecondary: {
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  choiceBtnSecondaryText: {
    fontSize: 12,
    fontWeight: '600',
  },
});
