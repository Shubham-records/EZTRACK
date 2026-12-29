import React, { useState, useMemo } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Platform,
  Modal as RNModal,
} from 'react-native';
import DateTimePicker from '@react-native-community/datetimepicker';
import { Ionicons } from '@expo/vector-icons';
import { format } from 'date-fns';
import { useTheme } from '../context/ThemeContext';
import { colors } from '../theme/colors';

const parseYmd = (val) => {
  if (!val) return null;
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) {
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const d = Number(m[3]);
      const dt = new Date(y, mo - 1, d);
      if (dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d) {
        return dt;
      }
    }
    const fallback = new Date(trimmed);
    return Number.isNaN(fallback.getTime()) ? null : fallback;
  }
  return null;
};

export default function DateField({
  label,
  value,
  displayValue,
  onChange,
  testID,
  error,
  errorTestID,
  minimumDate,
  maximumDate,
  disabled = false,
  placeholder = 'Select date',
  required = false,
  containerStyle,
}) {
  const { theme } = useTheme();
  const [showPicker, setShowPicker] = useState(false);
  const [iosDraft, setIosDraft] = useState(new Date());

  const parsedValue = useMemo(() => parseYmd(value), [value]);
  const minDateObj = useMemo(() => parseYmd(minimumDate) || undefined, [minimumDate]);
  const maxDateObj = useMemo(() => parseYmd(maximumDate) || undefined, [maximumDate]);

  const openPicker = () => {
    if (disabled) return;
    setIosDraft(parsedValue || new Date());
    setShowPicker(true);
  };

  const handleAndroidChange = (event, selectedDate) => {
    setShowPicker(false);
    if (event?.type === 'set' && selectedDate) {
      onChange?.(format(selectedDate, 'yyyy-MM-dd'));
    }
  };

  const handleIosChange = (_event, selectedDate) => {
    if (selectedDate) {
      setIosDraft(selectedDate);
    }
  };

  const confirmIos = () => {
    setShowPicker(false);
    onChange?.(format(iosDraft, 'yyyy-MM-dd'));
  };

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
        onPress={openPicker}
        accessibilityRole="button"
        accessibilityLabel={label || 'Date picker'}
        style={[
          styles.field,
          {
            backgroundColor: theme.colors.inputBg,
            borderColor: showError ? colors.danger : theme.colors.border,
            opacity: disabled ? 0.6 : 1,
          },
        ]}
      >
        <Ionicons
          name="calendar-outline"
          size={18}
          color={parsedValue ? colors.primary : theme.colors.textDim}
          style={styles.icon}
        />
        <Text
          style={[
            styles.valueText,
            { color: value ? theme.colors.text : theme.colors.textDim },
          ]}
          numberOfLines={1}
        >
          {displayValue || value || placeholder}
        </Text>
      </TouchableOpacity>

      {showError && (
        <View style={styles.errorContainer}>
          <Ionicons name="alert-circle" size={14} color={colors.danger} style={{ marginRight: 4 }} />
          <Text testID={errorTestID} style={styles.errorText}>
            {error}
          </Text>
        </View>
      )}

      {showPicker && Platform.OS !== 'ios' && (
        <DateTimePicker
          testID={testID ? `${testID}-picker` : undefined}
          value={parsedValue || new Date()}
          mode="date"
          display="default"
          minimumDate={minDateObj}
          maximumDate={maxDateObj}
          onChange={handleAndroidChange}
        />
      )}

      {showPicker && Platform.OS === 'ios' && (
        <RNModal transparent animationType="fade" visible onRequestClose={() => setShowPicker(false)}>
          <View style={styles.iosBackdrop}>
            <View style={[styles.iosCard, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
              <View style={[styles.iosHeader, { borderBottomColor: theme.colors.border }]}>
                <TouchableOpacity onPress={() => setShowPicker(false)}>
                  <Text style={{ color: theme.colors.textMuted, fontSize: 15, fontWeight: '600' }}>Cancel</Text>
                </TouchableOpacity>
                <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '700' }}>
                  {label || 'Select Date'}
                </Text>
                <TouchableOpacity onPress={confirmIos}>
                  <Text style={{ color: colors.primary, fontSize: 15, fontWeight: '700' }}>Done</Text>
                </TouchableOpacity>
              </View>
              <DateTimePicker
                testID={testID ? `${testID}-picker` : undefined}
                value={iosDraft}
                mode="date"
                display="spinner"
                minimumDate={minDateObj}
                maximumDate={maxDateObj}
                onChange={handleIosChange}
              />
            </View>
          </View>
        </RNModal>
      )}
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
    borderRadius: 12,
    borderWidth: 1.2,
    paddingHorizontal: 12,
    minHeight: 46,
  },
  icon: {
    marginRight: 8,
  },
  valueText: {
    flex: 1,
    fontSize: 14,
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
  iosBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'flex-end',
  },
  iosCard: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: 1,
    paddingBottom: 24,
  },
  iosHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: 1,
  },
});
