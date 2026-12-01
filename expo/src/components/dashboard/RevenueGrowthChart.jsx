import React from 'react';
import { Text } from 'react-native';
import { useTheme } from '../../context/ThemeContext';
import { ChartCard, ColumnChart, fmtInr } from '../charts/SimpleCharts';
import useCachedFetch from './useCachedFetch';

/** Revenue & Growth: last 6 months revenue / expenses / profit. GET /api/analytics/revenue-growth */
export default function RevenueGrowthChart({ gymId }) {
  const { theme } = useTheme();
  const { data, savedAt } = useCachedFetch({
    url: '/api/analytics/revenue-growth',
    cacheName: 'dash_revenue_growth',
    gymId,
  });
  const rows = Array.isArray(data) ? data : [];
  return (
    <ChartCard title="Revenue & Growth" subtitle="Income vs Expenses (Last 6 Months)" testID="dashboard-revenue-growth">
      <ColumnChart
        testID="dashboard-revenue-growth-chart"
        data={rows}
        labelKey="name"
        height={170}
        valueFormatter={fmtInr}
        series={[
          { key: 'revenue', label: 'Revenue', color: '#10b981' },
          { key: 'expenses', label: 'Expenses', color: '#f43f5e' },
          { key: 'profit', label: 'Profit', color: '#3b82f6' },
        ]}
      />
      {savedAt ? (
        <Text testID="dashboard-revenue-growth-saved" style={{ color: theme.colors.textDim, fontSize: 11, marginTop: 8 }}>
          Saved data (offline)
        </Text>
      ) : null}
    </ChartCard>
  );
}
