import React, { useState, useMemo } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../context/ThemeContext';
import Modal from './Modal';
import { colors } from '../theme/colors';

export default function SelectField({
  label,
  value,
  options = [],
  onChange,
  testID,
  error,
  errorTestID,
  disabled = false,
  placeholder = 'Select...',
  emptyText = 'No options available',
  required = false,
  containerStyle,
}) {
  const { theme } = useTheme();
  const [open, setOpen] = useState(false);

  const normalizedOptions = useMemo(
    () =>
      (options || []).map((opt) =>
        opt && typeof opt === 'object'
          ? { label: String(opt.label ?? opt.value ?? ''), value: opt.value }
          : { label: String(opt), value: opt }
      ),
    [options]
  );

  const selectedOption = useMemo(
    () => normalizedOptions.find((opt) => opt.value === value),
    [normalizedOptions, value]
  );

  const showError = !!error;

  return (
    <View style={[styles.container, containerStyle]}>
      {label ? (
        <View style={styles.labelRow}>
          <Text style={[styles.label, { color: theme.colors.text }]}>
            {label}
            {required && <Text style={{ color: colors.danger }}> *</Text>}
          </Text>
        </View>
      ) : null}

      <TouchableOpacity
        testID={testID}
        activeOpacity={0.75}
        disabled={disabled}
        onPress={() => {
          if (!disabled) setOpen(true);
        }}
        accessibilityRole="button"
        accessibilityLabel={label || 'Select option'}
        style={[
          styles.field,
          {
            backgroundColor: theme.colors.inputBg,
            borderColor: showError ? colors.danger : theme.colors.border,
            opacity: disabled ? 0.6 : 1,
          },
        ]}
      >
        <Text
          style={[
            styles.valueText,
            { color: selectedOption ? theme.colors.text : theme.colors.textDim },
          ]}
          numberOfLines={1}
        >
          {selectedOption ? selectedOption.label : placeholder}
        </Text>
        <Ionicons name="chevron-down" size={18} color={theme.colors.textMuted} />
      </TouchableOpacity>

      {showError && (
        <View style={styles.errorContainer}>
          <Ionicons name="alert-circle" size={14} color={colors.danger} style={{ marginRight: 4 }} />
          <Text testID={errorTestID} style={styles.errorText}>
            {error}
          </Text>
        </View>
      )}

      <Modal
        visible={open}
        onClose={() => setOpen(false)}
        title={label || 'Select'}
        isDirty={false}
      >
        {normalizedOptions.length === 0 ? (
          <Text style={[styles.emptyText, { color: theme.colors.textDim }]}>
            {emptyText}
          </Text>
        ) : (
          <View style={styles.optionsList}>
            {normalizedOptions.map((opt, idx) => {
              const isSelected = opt.value === value;
              const optSlug = opt.value === '' || opt.value == null ? 'empty' : String(opt.value);
              return (
                <TouchableOpacity
                  key={`${optSlug}-${idx}`}
                  testID={testID ? `${testID}-option-${optSlug}` : undefined}
                  activeOpacity={0.75}
                  onPress={() => {
                    onChange?.(opt.value);
                    setOpen(false);
                  }}
                  style={[
                    styles.optionRow,
                    {
                      backgroundColor: isSelected ? colors.primaryMuted : theme.colors.surfaceElevated,
                      borderColor: isSelected ? colors.primary : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.optionLabel,
                      {
                        color: isSelected ? colors.primary : theme.colors.text,
                        fontWeight: isSelected ? '700' : '500',
                      },
                    ]}
                  >
                    {opt.label}
                  </Text>
                  {isSelected && (
                    <Ionicons name="checkmark-circle" size={20} color={colors.primary} />
                  )}
                </TouchableOpacity>
              );
            })}
          </View>
        )}
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginBottom: 16,
    width: '100%',
  },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    marginBottom: 6,
  },
  label: {
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: 0.1,
  },
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: 12,
    borderWidth: 1.2,
    paddingHorizontal: 12,
    minHeight: 46,
  },
  valueText: {
    flex: 1,
    fontSize: 14,
    marginRight: 8,
  },
  errorContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 5,
  },
  errorText: {
    color: colors.danger,
    fontSize: 12,
    fontWeight: '500',
  },
  optionsList: {
    gap: 8,
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 13,
    paddingHorizontal: 14,
    borderRadius: 12,
    borderWidth: 1,
  },
  optionLabel: {
    fontSize: 14,
    flex: 1,
  },
  emptyText: {
    fontSize: 14,
    textAlign: 'center',
    paddingVertical: 20,
  },
});
