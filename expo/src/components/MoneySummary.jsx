import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useTheme } from '../context/ThemeContext';
import { colors } from '../theme/colors';

const formatAmount = (n) =>
  `₹${(Number(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** Small list of money lines. rows: [{ label, value, minus, strong, testID }]. A null value shows "—". */
export default function MoneySummary({ rows, testID }) {
  const { theme } = useTheme();
  return (
    <View testID={testID} style={styles.box}>
      {rows.map((row) => (
        <View key={row.label} style={styles.line}>
          <Text style={[styles.label, { color: theme.colors.textMuted }]}>{row.label}</Text>
          <Text
            testID={row.testID}
            style={[
              styles.value,
              { color: row.strong ? colors.primary : theme.colors.text },
            ]}
          >
            {row.minus && Number(row.value) > 0 ? '-' : ''}
            {row.value === null ? '—' : formatAmount(row.value)}
          </Text>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    marginTop: 8,
    marginBottom: 10,
    gap: 4,
  },
  line: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 10,
  },
  label: {
    fontSize: 13,
  },
  value: {
    fontSize: 13,
    fontWeight: '700',
  },
});
