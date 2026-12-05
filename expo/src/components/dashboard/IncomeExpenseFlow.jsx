import React, { useState, useMemo } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { format, startOfMonth } from 'date-fns';
import { useTheme } from '../../context/ThemeContext';
import { colors } from '../../theme/colors';
import DateField from '../DateField';
import { ChartCard, EmptyChart, fmtInr } from '../charts/SimpleCharts';
import useCachedFetch from './useCachedFetch';

const ymd = (d) => format(d, 'yyyy-MM-dd');

const INCOME_COLORS = ['#047857', '#059669', '#10b981', '#34d399'];
const EXPENSE_COLORS = ['#f43f5e', '#fbbf24', '#f87171', '#fb7185'];

/**
 * Income vs Expense (mirrors web Sankey flow).
 * GET /api/analytics/sankey?date_from=&date_to=
 * sankeyData rows: [["From","To","Amount"], [source,"Total Revenue",x], ["Total Revenue", category, y], ["Total Revenue","Net Profit", z]]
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

  const { income, outflow, surplus, totalIn, totalOut } = useMemo(() => {
    const rows = (data?.sankeyData || []).slice(1);
    const inc = rows
      .filter((r) => r[1] === 'Total Revenue')
      .map((r, i) => ({
        name: r[0],
        value: Number(r[2]) || 0,
        color: INCOME_COLORS[i % INCOME_COLORS.length],
      }));
    const out = rows
      .filter((r) => r[0] === 'Total Revenue' && r[1] !== 'Net Profit')
      .map((r, i) => ({
        name: r[1],
        value: Number(r[2]) || 0,
        color: EXPENSE_COLORS[i % EXPENSE_COLORS.length],
      }));
    const netRow = rows.find((r) => r[0] === 'Total Revenue' && r[1] === 'Net Profit');
    const netVal = netRow ? Number(netRow[2]) || 0 : 0;
    const tIn = inc.reduce((s, r) => s + r.value, 0);
    const tOut = out.reduce((s, r) => s + r.value, 0) + Math.max(0, netVal);
    return {
      income: inc,
      outflow: out,
      surplus: netVal,
      totalIn: tIn,
      totalOut: tOut,
    };
  }, [data]);

  const rightNodes = useMemo(() => {
    const list = [...outflow];
    if (surplus !== 0 || list.length === 0) {
      list.push({
        name: surplus >= 0 ? 'Net Profit' : 'Net Deficit',
        value: Math.abs(surplus),
        rawValue: surplus,
        color: surplus >= 0 ? '#10b981' : '#f43f5e',
        isProfit: true,
      });
    }
    return list;
  }, [outflow, surplus]);

  const pct = (val, total) => (total > 0 ? `${Math.round((val / total) * 100)}%` : '0%');

  return (
    <ChartCard
      title="Income vs Expense"
      testID="dashboard-income-expense"
      right={
        <View style={{ alignItems: 'flex-end' }}>
          <Text style={[styles.surplusLabel, { color: theme.colors.textMuted }]}>Surplus</Text>
          <Text
            testID="dashboard-income-expense-surplus"
            style={[styles.surplusValue, { color: surplus >= 0 ? colors.success : colors.danger }]}
          >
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

      {!data?.sankeyData || (income.length === 0 && outflow.length === 0) ? (
        <EmptyChart text="No income/expense flow to display for this period" />
      ) : (
        <View style={styles.sankeyWrap}>
          {/* Left column: Income Sources */}
          <View style={styles.sideCol}>
            <Text style={[styles.colHeader, { color: theme.colors.textMuted }]}>Income</Text>
            {income.map((item, idx) => (
              <View
                key={`${item.name}-${idx}`}
                testID={`dashboard-flow-income-${idx}`}
                style={[
                  styles.nodeCard,
                  { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border },
                ]}
              >
                <View style={[styles.nodeBar, { backgroundColor: item.color }]} />
                <View style={styles.nodeBody}>
                  <Text style={[styles.nodeName, { color: theme.colors.text }]} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <View style={styles.nodeMeta}>
                    <Text style={[styles.nodeVal, { color: item.color }]}>{fmtInr(item.value)}</Text>
                    <Text style={[styles.nodePct, { color: theme.colors.textDim }]}>{pct(item.value, totalIn)}</Text>
                  </View>
                </View>
              </View>
            ))}
          </View>

          {/* Center hub: Total Revenue */}
          <View style={styles.hubCol}>
            <View style={[styles.connectorLine, { backgroundColor: '#10b98140' }]} />
            <View style={[styles.hubCard, { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border }]}>
              <View style={styles.hubStack}>
                {income.map((item, i) => (
                  <View
                    key={`hub-in-${i}`}
                    style={{
                      flex: Math.max(item.value, 0.001),
                      backgroundColor: item.color,
                    }}
                  />
                ))}
              </View>
              <Text style={[styles.hubLabel, { color: theme.colors.textMuted }]}>Total{'\n'}Revenue</Text>
              <Text style={[styles.hubTotal, { color: theme.colors.text }]} numberOfLines={1} adjustsFontSizeToFit>
                {fmtInr(totalIn)}
              </Text>
            </View>
            <View style={[styles.connectorLine, { backgroundColor: '#f43f5e40' }]} />
          </View>

          {/* Right column: Expenses & Net Profit */}
          <View style={styles.sideCol}>
            <Text style={[styles.colHeader, { color: theme.colors.textMuted, textAlign: 'right' }]}>Allocation</Text>
            {rightNodes.map((item, idx) => (
              <View
                key={`${item.name}-${idx}`}
                testID={item.isProfit ? 'dashboard-flow-profit-0' : `dashboard-flow-expense-${idx}`}
                style={[
                  styles.nodeCard,
                  styles.nodeCardRight,
                  { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border },
                ]}
              >
                <View style={styles.nodeBody}>
                  <Text style={[styles.nodeName, { color: theme.colors.text }]} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <View style={styles.nodeMeta}>
                    <Text style={[styles.nodeVal, { color: item.color }]}>
                      {item.isProfit ? fmtInr(item.rawValue) : fmtInr(item.value)}
                    </Text>
                    <Text style={[styles.nodePct, { color: theme.colors.textDim }]}>
                      {pct(item.value, totalOut || totalIn)}
                    </Text>
                  </View>
                </View>
                <View style={[styles.nodeBar, { backgroundColor: item.color }]} />
              </View>
            ))}
          </View>
        </View>
      )}

      {savedAt ? <Text style={[styles.offlineNote, { color: theme.colors.textDim }]}>Saved data (offline)</Text> : null}
    </ChartCard>
  );
}

const styles = StyleSheet.create({
  surplusLabel: { fontSize: 10, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.6 },
  surplusValue: { fontSize: 22, fontWeight: '800', letterSpacing: -0.4 },
  dates: { flexDirection: 'row', marginBottom: 12 },
  sankeyWrap: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4 },
  sideCol: { flex: 1.35, gap: 6 },
  colHeader: { fontSize: 10, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 2 },
  nodeCard: {
    flexDirection: 'row',
    alignItems: 'stretch',
    borderRadius: 8,
    borderWidth: 1,
    overflow: 'hidden',
  },
  nodeCardRight: { justifyContent: 'space-between' },
  nodeBar: { width: 5 },
  nodeBody: { flex: 1, paddingHorizontal: 8, paddingVertical: 6 },
  nodeName: { fontSize: 11, fontWeight: '700' },
  nodeMeta: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', marginTop: 2, gap: 4 },
  nodeVal: { fontSize: 11, fontWeight: '800' },
  nodePct: { fontSize: 10, fontWeight: '600' },
  hubCol: { width: 72, alignItems: 'center', justifyContent: 'center' },
  connectorLine: { width: '100%', height: 2, marginVertical: 4, borderRadius: 1 },
  hubCard: {
    width: '100%',
    borderRadius: 10,
    borderWidth: 1,
    padding: 6,
    alignItems: 'center',
  },
  hubStack: {
    width: '100%',
    height: 10,
    borderRadius: 5,
    overflow: 'hidden',
    flexDirection: 'row',
    marginBottom: 6,
  },
  hubLabel: { fontSize: 9, fontWeight: '800', textTransform: 'uppercase', textAlign: 'center', lineHeight: 11 },
  hubTotal: { fontSize: 12, fontWeight: '800', marginTop: 2 },
  offlineNote: { fontSize: 11, marginTop: 8 },
});
