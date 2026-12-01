import React, { useState, useMemo } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { format, startOfMonth } from 'date-fns';
import { useTheme } from '../../context/ThemeContext';
import { colors } from '../../theme/colors';
import DateField from '../DateField';
import { ChartCard, EmptyChart, fmtInr } from '../charts/SimpleCharts';
import useCachedFetch from './useCachedFetch';

const ymd = (d) => format(d, 'yyyy-MM-dd');

/**
 * Income vs Expense (web Sankey, simplified). GET /api/analytics/sankey?date_from=&date_to=
 * sankeyData rows: [["From","To","Amount"], [source,"Total Revenue",x], ["Total Revenue", category, y], ["Total Revenue","Net Profit", z]]
 * Rendered as two bar lists (income sources, spending + surplus) with the date range as on web.
 */
export default function IncomeExpenseFlow({ gymId }) {
  const { theme } = useTheme();
  const [start, setStart] = useState(ymd(startOfMonth(new Date())));
  const [end, setEnd] = useState(ymd(new Date()));

  const { data, savedAt } = useCachedFetch({
    url: `/api/analytics/sankey?date_from=${start}&date_to=${end}`,
    cacheName: `dash_sankey_${start}_${end}`,
    gymId,
  });

  const { income, outflow, surplus, totalIn } = useMemo(() => {
    const rows = (data?.sankeyData || []).slice(1);
    const inc = rows.filter((r) => r[1] === 'Total Revenue').map((r) => ({ name: r[0], value: Number(r[2]) || 0 }));
    const out = rows.filter((r) => r[0] === 'Total Revenue' && r[1] !== 'Net Profit').map((r) => ({ name: r[1], value: Number(r[2]) || 0 }));
    const net = rows.find((r) => r[0] === 'Total Revenue' && r[1] === 'Net Profit');
    return {
      income: inc,
      outflow: out,
      surplus: net ? Number(net[2]) || 0 : 0,
      totalIn: inc.reduce((s, r) => s + r.value, 0),
    };
  }, [data]);

  const Bars = ({ rows, color, prefix }) =>
    rows.map((r, i) => (
      <View key={`${r.name}-${i}`} style={styles.barRow} testID={`${prefix}-${i}`}>
        <View style={styles.barHead}>
          <Text style={[styles.barName, { color: theme.colors.text }]} numberOfLines={1}>{r.name}</Text>
          <Text style={[styles.barVal, { color: theme.colors.text }]}>{fmtInr(r.value)}</Text>
        </View>
        <View style={[styles.track, { backgroundColor: theme.colors.surfaceElevated }]}>
          <View style={{ width: `${totalIn > 0 ? Math.min(100, (r.value / totalIn) * 100) : 0}%`, height: '100%', backgroundColor: color, borderRadius: 4 }} />
        </View>
      </View>
    ));

  return (
    <ChartCard
      title="Income vs Expense"
      testID="dashboard-income-expense"
      right={
        <View style={{ alignItems: 'flex-end' }}>
          <Text style={{ fontSize: 10, fontWeight: '800', color: theme.colors.textMuted, textTransform: 'uppercase' }}>Surplus</Text>
          <Text testID="dashboard-income-expense-surplus" style={{ fontSize: 20, fontWeight: '800', color: surplus >= 0 ? colors.success : colors.danger }}>
            {fmtInr(surplus)}
          </Text>
        </View>
      }
    >
      <View style={styles.dates}>
        <DateField containerStyle={{ flex: 1 }} label="From" value={start} onChange={setStart} maximumDate={end} testID="dashboard-flow-from" />
        <View style={{ width: 10 }} />
        <DateField containerStyle={{ flex: 1 }} label="To" value={end} onChange={setEnd} minimumDate={start} testID="dashboard-flow-to" />
      </View>
      {!data?.sankeyData ? (
        <EmptyChart text="No income/expense flow to display for this period" />
      ) : (
        <View>
          <Text style={[styles.section, { color: theme.colors.textMuted }]}>Income</Text>
          <Bars rows={income} color="#10b981" prefix="dashboard-flow-income" />
          <Text style={[styles.section, { color: theme.colors.textMuted }]}>Expenses and surplus</Text>
          <Bars rows={outflow} color="#f43f5e" prefix="dashboard-flow-expense" />
          <Bars rows={[{ name: 'Net Profit', value: surplus }]} color="#3b82f6" prefix="dashboard-flow-profit" />
        </View>
      )}
      {savedAt ? <Text style={{ color: theme.colors.textDim, fontSize: 11, marginTop: 8 }}>Saved data (offline)</Text> : null}
    </ChartCard>
  );
}

const styles = StyleSheet.create({
  dates: { flexDirection: 'row', marginBottom: 8 },
  section: { fontSize: 11, fontWeight: '800', textTransform: 'uppercase', marginTop: 8, marginBottom: 6 },
  barRow: { marginBottom: 8 },
  barHead: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 3 },
  barName: { flex: 1, fontSize: 13 },
  barVal: { fontSize: 13, fontWeight: '700' },
  track: { height: 8, borderRadius: 4, overflow: 'hidden' },
});
