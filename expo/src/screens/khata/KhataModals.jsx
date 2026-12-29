import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../context/ThemeContext';
import Modal from '../../components/Modal';
import Input from '../../components/Input';
import DateField from '../../components/DateField';
import Button from '../../components/Button';
import MoneySummary from '../../components/MoneySummary';
import { checkDuePayment, duePaymentRows } from '../../services/pricing';
import { colors } from '../../theme/colors';
import {
  CATEGORY_OPTIONS,
  PAYMENT_MODE_OPTIONS,
  categoryBalance,
  categoryLabel,
  formatKhataDate,
  formatRupees,
  todayIso,
} from './khataHelpers';

function FormErrorBanner({ message, testID }) {
  if (!message) return null;
  return (
    <View testID={testID} style={styles.errorBanner} accessibilityRole="alert">
      <Ionicons name="alert-circle" size={16} color={colors.danger} style={{ marginRight: 8 }} />
      <Text style={styles.errorBannerText}>{message}</Text>
    </View>
  );
}

export function CustomerFormModal({
  visible,
  editingCustomer,
  form,
  formError,
  saving,
  isDirty,
  onChange,
  onSubmit,
  onClose,
}) {
  // Ignore close actions while a save is running.
  const handleClose = () => {
    if (saving) return;
    onClose?.();
  };

  return (
    <Modal
      visible={visible}
      onClose={handleClose}
      title={editingCustomer ? 'Edit customer' : 'Add customer'}
      isDirty={isDirty && !saving}
    >
      <FormErrorBanner message={formError} testID="khata-customer-form-error" />

      <Input
        testID="khata-customer-name-input"
        label="Name"
        required
        maxLength={120}
        value={form.name}
        onChangeText={(text) => onChange({ name: text })}
        placeholder="Customer name"
      />

      <Input
        testID="khata-customer-phone-input"
        label="Phone (optional)"
        keyboardType="phone-pad"
        maxLength={30}
        value={form.phone}
        onChangeText={(text) => onChange({ phone: text })}
        placeholder="10-digit phone number"
      />

      <Input
        testID="khata-customer-notes-input"
        label="Notes (optional)"
        multiline
        numberOfLines={3}
        maxLength={1000}
        value={form.notes}
        onChangeText={(text) => onChange({ notes: text })}
        placeholder="Short note..."
      />

      <View style={styles.actionsRow}>
        <Button
          testID="khata-customer-cancel"
          title="Cancel"
          variant="secondary"
          disabled={saving}
          onPress={handleClose}
          style={styles.actionBtn}
        />
        <Button
          testID="khata-customer-submit"
          title={editingCustomer ? 'Save changes' : 'Add customer'}
          loading={saving}
          disabled={saving}
          onPress={onSubmit}
          style={styles.actionBtn}
        />
      </View>
    </Modal>
  );
}

export function EntryFormModal({
  visible,
  editingEntry,
  customer,
  form,
  formError,
  saving,
  isDirty,
  onChange,
  onSubmit,
  onClose,
}) {
  const { theme } = useTheme();
  const title = editingEntry
    ? 'Edit entry'
    : form.entryType === 'GAVE'
    ? 'You gave'
    : 'You got';

  // Ignore close actions while a save is running.
  const handleClose = () => {
    if (saving) return;
    onClose?.();
  };

  return (
    <Modal
      visible={visible}
      onClose={handleClose}
      title={title}
      isDirty={isDirty && !saving}
    >
      <FormErrorBanner message={formError} testID="khata-entry-form-error" />

      <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Entry type</Text>
      <View style={styles.typeRow}>
        <TouchableOpacity
          testID="khata-entry-type-gave"
          activeOpacity={0.8}
          onPress={() => onChange({ entryType: 'GAVE' })}
          style={[
            styles.typePill,
            {
              backgroundColor:
                form.entryType === 'GAVE' ? colors.dangerBg : theme.colors.surfaceElevated,
              borderColor:
                form.entryType === 'GAVE' ? colors.danger : theme.colors.border,
            },
          ]}
        >
          <Ionicons
            name="arrow-up-circle-outline"
            size={16}
            color={form.entryType === 'GAVE' ? colors.danger : theme.colors.textMuted}
            style={{ marginRight: 6 }}
          />
          <Text
            style={[
              styles.typePillText,
              { color: form.entryType === 'GAVE' ? colors.danger : theme.colors.textMuted },
            ]}
          >
            You gave
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          testID="khata-entry-type-got"
          activeOpacity={0.8}
          onPress={() => onChange({ entryType: 'GOT' })}
          style={[
            styles.typePill,
            {
              backgroundColor:
                form.entryType === 'GOT' ? colors.successBg : theme.colors.surfaceElevated,
              borderColor:
                form.entryType === 'GOT' ? colors.success : theme.colors.border,
            },
          ]}
        >
          <Ionicons
            name="arrow-down-circle-outline"
            size={16}
            color={form.entryType === 'GOT' ? colors.success : theme.colors.textMuted}
            style={{ marginRight: 6 }}
          />
          <Text
            style={[
              styles.typePillText,
              { color: form.entryType === 'GOT' ? colors.success : theme.colors.textMuted },
            ]}
          >
            You got
          </Text>
        </TouchableOpacity>
      </View>

      <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Category</Text>
      <View style={styles.modeRow}>
        {CATEGORY_OPTIONS.filter((opt) => opt.key !== 'all').map((opt) => {
          const value = opt.key.toUpperCase();
          const active = form.category === value;
          return (
            <TouchableOpacity
              key={opt.key}
              testID={`khata-entry-category-${opt.key}`}
              activeOpacity={0.75}
              onPress={() => onChange({ category: value })}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              style={[
                styles.modePill,
                {
                  backgroundColor: active ? colors.primaryMuted : theme.colors.surfaceElevated,
                  borderColor: active ? colors.primary : theme.colors.border,
                },
              ]}
            >
              <Text
                style={[
                  styles.modePillText,
                  { color: active ? colors.primary : theme.colors.textMuted },
                ]}
              >
                {opt.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <Text testID="khata-entry-due" style={[styles.dueText, { color: theme.colors.textMuted }]}>
        {form.category
          ? `${categoryLabel(form.category)} due: ₹${formatRupees(
              Math.max(0, Number(categoryBalance(customer, form.category.toLowerCase())) || 0)
            )}`
          : 'Choose Supplement or Member'}
      </Text>

      <Input
        testID="khata-entry-amount-input"
        label="Amount (₹)"
        required
        keyboardType="decimal-pad"
        value={form.amount}
        onChangeText={(text) => onChange({ amount: text })}
        placeholder="0"
      />

      {!editingEntry && form.entryType === 'GOT' && form.category ? (
        <>
          <Input
            testID="khata-entry-discount-input"
            label="Discount (₹)"
            keyboardType="decimal-pad"
            value={form.discount}
            onChangeText={(text) => onChange({ discount: text })}
            placeholder="0"
          />
          <MoneySummary
            testID="khata-entry-money-summary"
            rows={duePaymentRows(
              checkDuePayment({
                due: categoryBalance(customer, String(form.category).toLowerCase()),
                amountText: form.amount,
                discountText: form.discount,
              })
            )}
          />
        </>
      ) : null}

      <DateField
        testID="khata-entry-date-input"
        label="Date"
        value={form.entryDate}
        displayValue={formatKhataDate(form.entryDate, 'Select date')}
        maximumDate={todayIso()}
        onChange={(dateStr) => onChange({ entryDate: dateStr })}
      />

      <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Payment mode</Text>
      <View style={styles.modeRow}>
        {PAYMENT_MODE_OPTIONS.map((opt) => {
          const active = form.paymentMode === opt.key;
          return (
            <TouchableOpacity
              key={opt.key || 'none'}
              testID={`khata-entry-mode-${(opt.key || 'none').toLowerCase()}`}
              activeOpacity={0.75}
              onPress={() => onChange({ paymentMode: opt.key })}
              style={[
                styles.modePill,
                {
                  backgroundColor: active ? colors.primaryMuted : theme.colors.surfaceElevated,
                  borderColor: active ? colors.primary : theme.colors.border,
                },
              ]}
            >
              <Text
                style={[
                  styles.modePillText,
                  { color: active ? colors.primary : theme.colors.textMuted },
                ]}
              >
                {opt.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <Input
        testID="khata-entry-note-input"
        label="Note (optional)"
        multiline
        numberOfLines={2}
        maxLength={300}
        value={form.note}
        onChangeText={(text) => onChange({ note: text })}
        placeholder="Add a short note..."
      />

      <View style={styles.actionsRow}>
        <Button
          testID="khata-entry-cancel"
          title="Cancel"
          variant="secondary"
          disabled={saving}
          onPress={handleClose}
          style={styles.actionBtn}
        />
        <Button
          testID="khata-entry-submit"
          title="Save"
          loading={saving}
          disabled={saving}
          onPress={onSubmit}
          style={styles.actionBtn}
        />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.dangerBg,
    borderWidth: 1,
    borderColor: 'rgba(239, 68, 68, 0.35)',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: 14,
  },
  errorBannerText: {
    flex: 1,
    color: colors.danger,
    fontSize: 13,
    fontWeight: '600',
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 6,
  },
  typeRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 16,
  },
  typePill: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: 1.2,
  },
  typePillText: {
    fontSize: 13,
    fontWeight: '700',
  },
  dueText: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: -8,
    marginBottom: 12,
  },
  modeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 16,
  },
  modePill: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 9999,
    borderWidth: 1,
  },
  modePillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  actionsRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 4,
  },
  actionBtn: {
    flex: 1,
  },
});
