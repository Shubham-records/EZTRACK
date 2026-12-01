import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useTheme } from '../../context/ThemeContext';

export const CHART_COLORS = ['#14b8a6', '#3b82f6', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899'];

export const fmtInr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;

export function ChartCard({ title, subtitle, children, testID, right }) {
  const { theme } = useTheme();
  return (
    <View
      testID={testID}
      style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}
    >
      <View style={styles.cardHead}>
        <View style={{ flex: 1 }}>
          <Text style={[styles.cardTitle, { color: theme.colors.textMuted }]}>{title}</Text>
          {subtitle ? <Text style={[styles.cardSub, { color: theme.colors.textDim }]}>{subtitle}</Text> : null}
        </View>
        {right}
      </View>
      {children}
    </View>
  );
}

export function KpiCard({ label, value, color, testID }) {
  const { theme } = useTheme();
  return (
    <View
      testID={testID}
      style={[styles.kpi, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}
    >
      <Text style={[styles.kpiLabel, { color: theme.colors.textMuted }]} numberOfLines={1}>
        {label}
      </Text>
      <Text style={[styles.kpiValue, { color: color || theme.colors.text }]} numberOfLines={1} adjustsFontSizeToFit>
        {String(value)}
      </Text>
    </View>
  );
}

export function EmptyChart({ text = 'No data for this period' }) {
  const { theme } = useTheme();
  return (
    <View style={styles.empty}>
      <Text style={{ color: theme.colors.textDim, fontSize: 13 }}>{text}</Text>
    </View>
  );
}

/** Proportional stacked bar plus legend (stands in for web pie charts). */
export function ProportionBar({ data = [], valueFormatter, testID }) {
  const { theme } = useTheme();
  const total = data.reduce((s, d) => s + (Number(d.value) || 0), 0);
  if (!data.length || total <= 0) return <EmptyChart />;
  const fmt = valueFormatter || ((v) => String(v));
  return (
    <View testID={testID}>
      <View style={styles.stack}>
        {data.map((d, i) => (
          <View
            key={`${d.name}-${i}`}
            style={{ flex: Math.max(Number(d.value) || 0, 0.0001), backgroundColor: CHART_COLORS[i % CHART_COLORS.length] }}
          />
        ))}
      </View>
      {data.map((d, i) => (
        <View key={`l-${d.name}-${i}`} style={styles.legendRow}>
          <View style={[styles.dot, { backgroundColor: CHART_COLORS[i % CHART_COLORS.length] }]} />
          <Text style={[styles.legendName, { color: theme.colors.text }]} numberOfLines={1}>
            {d.name}
          </Text>
          <Text style={[styles.legendVal, { color: theme.colors.text }]}>{fmt(d.value)}</Text>
          <Text style={[styles.legendPct, { color: theme.colors.textDim }]}>
            {((Number(d.value) / total) * 100).toFixed(1)}%
          </Text>
        </View>
      ))}
    </View>
  );
}

/** Vertical columns. series: [{key,label,color}] ; data rows keyed by labelKey. */
export function ColumnChart({ data = [], labelKey = 'name', series, height = 150, valueFormatter, testID }) {
  const { theme } = useTheme();
  const fmt = valueFormatter || ((v) => String(v));
  const defs = series && series.length ? series : [{ key: 'value', label: 'Value', color: CHART_COLORS[0] }];
  const max = Math.max(1, ...data.flatMap((d) => defs.map((s) => Math.abs(Number(d[s.key]) || 0))));
  if (!data.length) return <EmptyChart />;
  return (
    <View testID={testID}>
      <View style={[styles.cols, { height }]}>
        {data.map((d, i) => (
          <View key={`${d[labelKey]}-${i}`} style={styles.colGroup}>
            <View style={styles.colBars}>
              {defs.map((s) => {
                const v = Number(d[s.key]) || 0;
                const h = Math.max((Math.abs(v) / max) * (height - 34), v !== 0 ? 2 : 0);
                return (
                  <View key={s.key} style={styles.colWrap}>
                    <Text style={[styles.colVal, { color: theme.colors.textDim }]} numberOfLines={1}>
                      {v ? fmt(v) : ''}
                    </Text>
                    <View style={{ height: h, backgroundColor: v < 0 ? '#f43f5e' : s.color, borderTopLeftRadius: 3, borderTopRightRadius: 3, width: '100%' }} />
                  </View>
                );
              })}
            </View>
            <Text style={[styles.colLabel, { color: theme.colors.textDim }]} numberOfLines={1}>
              {String(d[labelKey] ?? '')}
            </Text>
          </View>
        ))}
      </View>
      {defs.length > 1 && (
        <View style={styles.legendInline}>
          {defs.map((s) => (
            <View key={s.key} style={styles.legendInlineItem}>
              <View style={[styles.dot, { backgroundColor: s.color }]} />
              <Text style={{ color: theme.colors.textMuted, fontSize: 11 }}>{s.label}</Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 14, padding: 14, marginBottom: 12 },
  cardHead: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 10 },
  cardTitle: { fontSize: 12, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.6 },
  cardSub: { fontSize: 11, marginTop: 2 },
  kpi: { width: '48.5%', borderWidth: 1, borderRadius: 12, padding: 12, marginBottom: 8 },
  kpiLabel: { fontSize: 10, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 },
  kpiValue: { fontSize: 22, fontWeight: '800' },
  empty: { alignItems: 'center', justifyContent: 'center', paddingVertical: 28 },
  stack: { flexDirection: 'row', height: 14, borderRadius: 7, overflow: 'hidden', marginBottom: 10 },
  legendRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 4 },
  dot: { width: 8, height: 8, borderRadius: 4, marginRight: 8 },
  legendName: { flex: 1, fontSize: 13 },
  legendVal: { fontSize: 13, fontWeight: '700', marginLeft: 8 },
  legendPct: { fontSize: 11, width: 46, textAlign: 'right' },
  cols: { flexDirection: 'row', alignItems: 'flex-end' },
  colGroup: { flex: 1, alignItems: 'center', justifyContent: 'flex-end', height: '100%', paddingHorizontal: 2 },
  colBars: { flexDirection: 'row', alignItems: 'flex-end', flex: 1, width: '100%', gap: 2 },
  colWrap: { flex: 1, justifyContent: 'flex-end', alignItems: 'center' },
  colVal: { fontSize: 8, marginBottom: 2 },
  colLabel: { fontSize: 10, marginTop: 4 },
  legendInline: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 8, gap: 12 },
  legendInlineItem: { flexDirection: 'row', alignItems: 'center' },
});
