import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useTheme } from '../context/ThemeContext';

const SEGMENTS = [
  { key: 'Underweight', flex: 14, color: '#60a5fa', label: 'Underweight (< 18.5)' },
  { key: 'Normal', flex: 26, color: '#34d399', label: 'Normal (18.5 - 24.9)' },
  { key: 'Overweight', flex: 20, color: '#fb923c', label: 'Overweight (25 - 29.9)' },
  { key: 'Obese', flex: 40, color: '#fb7185', label: 'Obese (≥ 30)' },
];

export const BMI_DISCLAIMER =
  "Note: BMI is a general indicator and doesn't account for factors like muscle mass, bone density, age, and sex. Consult a professional for accurate health assessment.";

/** Web BMI visual: 15-40+ segmented bar with indicator, scale numbers, category legend, disclaimer. */
export default function BmiScale({ bmi }) {
  const { theme } = useTheme();
  const pct = bmi ? Math.min(Math.max(((bmi - 15) / (40 - 15)) * 100, 0), 100) : 0;
  return (
    <View testID="bmi-scale">
      {bmi ? (
        <View style={styles.barWrap}>
          <View style={[styles.bar, { backgroundColor: theme.colors.surfaceElevated }]}>
            {SEGMENTS.map((s) => (
              <View key={s.key} testID={`bmi-scale-seg-${s.key.toLowerCase()}`} style={{ flex: s.flex, backgroundColor: s.color }} />
            ))}
          </View>
          <View testID="bmi-scale-indicator" style={[styles.indicator, { left: `${pct}%`, backgroundColor: theme.colors.text }]}>
            <View style={[styles.knob, { backgroundColor: theme.colors.text }]} />
          </View>
          <View style={styles.ticks}>
            {['15', '18.5', '25', '30', '40+'].map((t) => (
              <Text key={t} style={{ fontSize: 10, color: theme.colors.textDim, fontWeight: '500' }}>{t}</Text>
            ))}
          </View>
        </View>
      ) : null}

      <Text style={[styles.refTitle, { color: theme.colors.text }]}>BMI Categories Reference</Text>
      <View style={styles.legend} testID="bmi-scale-legend">
        {SEGMENTS.map((s) => (
          <View key={s.key} style={styles.legendItem}>
            <View style={[styles.dot, { backgroundColor: s.color }]} />
            <Text style={{ fontSize: 12, color: theme.colors.textMuted }}>{s.label}</Text>
          </View>
        ))}
      </View>
      <Text testID="bmi-disclaimer" style={[styles.disclaimer, { color: theme.colors.textDim }]}>{BMI_DISCLAIMER}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  barWrap: { paddingTop: 22, marginBottom: 20 },
  bar: { height: 14, borderRadius: 7, overflow: 'hidden', flexDirection: 'row' },
  indicator: { position: 'absolute', top: 0, width: 2, height: 36 },
  knob: { position: 'absolute', top: 14, left: -5, width: 12, height: 12, borderRadius: 6 },
  ticks: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 4 },
  refTitle: { fontSize: 13, fontWeight: '800', marginBottom: 8 },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  legendItem: { flexDirection: 'row', alignItems: 'center', width: '46%' },
  dot: { width: 10, height: 10, borderRadius: 5, marginRight: 8 },
  disclaimer: { fontSize: 11, marginTop: 10, lineHeight: 15 },
});
