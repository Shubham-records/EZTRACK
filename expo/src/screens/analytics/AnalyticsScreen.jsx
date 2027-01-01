import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { format, startOfMonth, startOfQuarter, startOfYear, subMonths, endOfMonth } from 'date-fns';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { api } from '../../services/api';
import { saveFinanceCache, loadFinanceCache } from '../../services/financeCache';
import Header from '../../components/Header';
import MobileDrawer from '../../components/MobileDrawer';
import AccessDenied from '../../components/AccessDenied';
import DateField from '../../components/DateField';
import SelectField from '../../components/SelectField';
import { colors } from '../../theme/colors';
import {
  ChartCard,
  KpiCard,
  EmptyChart,
  ProportionBar,
  ColumnChart,
  CHART_COLORS,
  fmtInr,
} from '../../components/charts/SimpleCharts';

const ymd = (d) => format(d, 'yyyy-MM-dd');

const TABS = [
  { id: 'members', label: 'Members', icon: 'people-outline' },
  { id: 'revenue', label: 'Revenue', icon: 'cash-outline' },
  { id: 'protein', label: 'Protein', icon: 'cube-outline' },
  { id: 'expenses', label: 'Expenses', icon: 'wallet-outline' },
  { id: 'pending', label: 'Pending', icon: 'time-outline' },
];

const PRESETS = [
  { value: 'thisMonth', label: 'This Month' },
  { value: 'previousMonth', label: 'Prev Month' },
  { value: 'thisQuarter', label: 'Quarter' },
  { value: 'thisYear', label: 'This Year' },
  { value: 'all', label: 'All Time' },
  { value: 'custom', label: 'Custom' },
];

const rangeFromPreset = (preset) => {
  const now = new Date();
  const today = ymd(now);
  switch (preset) {
    case 'previousMonth': {
      const prev = subMonths(now, 1);
      return { date_from: ymd(startOfMonth(prev)), date_to: ymd(endOfMonth(prev)) };
    }
    case 'thisQuarter':
      return { date_from: ymd(startOfQuarter(now)), date_to: today };
    case 'thisYear':
      return { date_from: ymd(startOfYear(now)), date_to: today };
    case 'all':
      return { date_from: '2000-01-01', date_to: today };
    case 'thisMonth':
    default:
      return { date_from: ymd(startOfMonth(now)), date_to: today };
  }
};

const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// One block per web "sheet": title line, header row, data rows, blank line.
const sheetToCsv = (name, rows) => {
  const list = Array.isArray(rows) ? rows : [];
  const cols = [];
  list.forEach((r) => Object.keys(r || {}).forEach((k) => { if (!cols.includes(k)) cols.push(k); }));
  const lines = [csvCell(name)];
  if (cols.length) {
    lines.push(cols.map(csvCell).join(','));
    list.forEach((r) => lines.push(cols.map((c) => csvCell(r?.[c])).join(',')));
  }
  lines.push('');
  return lines.join('\n');
};

const num = (v) => Number(v) || 0;

export default function AnalyticsScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, gymId } = useAuth();
  const { showToast } = useToast();

  const allowed = userRole === 'OWNER' || userRole === 'MANAGER';

  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [activeTab, setActiveTab] = useState('members');
  const [preset, setPreset] = useState('thisMonth');
  const [customFrom, setCustomFrom] = useState(ymd(startOfMonth(new Date())));
  const [customTo, setCustomTo] = useState(ymd(new Date()));
  const [brandFilter, setBrandFilter] = useState('all');
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [data, setData] = useState({ members: null, revenue: null, protein: null, expenses: null, pending: null });
  const [savedAt, setSavedAt] = useState({});
  const reqId = useRef(0);

  const getDateParams = useCallback(
    () => (preset === 'custom' ? { date_from: customFrom, date_to: customTo } : rangeFromPreset(preset)),
    [preset, customFrom, customTo]
  );

  const fetchTab = useCallback(
    async (tab) => {
      if (!allowed) return;
      const myReq = ++reqId.current;
      setLoading(true);
      const { date_from, date_to } = getDateParams();
      const qs = new URLSearchParams({ date_from, date_to });
      if (tab === 'protein' && brandFilter !== 'all') qs.set('brand', brandFilter);
      const endpoints = {
        members: `/api/analytics/members?${qs}`,
        revenue: `/api/analytics/revenue?${qs}`,
        expenses: `/api/analytics/expenses?${qs}`,
        pending: '/api/analytics/pending',
        protein: `/api/analytics/protein?${qs}`,
      };
      const cacheName = `analytics_${tab}`;
      try {
        const res = await api.get(endpoints[tab]);
        if (myReq !== reqId.current) return;
        if (res.ok && res.data) {
          setData((prev) => ({ ...prev, [tab]: res.data }));
          setSavedAt((prev) => ({ ...prev, [tab]: null }));
          saveFinanceCache(cacheName, res.data, gymId);
        } else if (res.status && res.status >= 400) {
          showToast(`Failed to load ${tab} analytics (${res.status})`, 'error');
        } else {
          throw new Error('offline');
        }
      } catch (_) {
        if (myReq !== reqId.current) return;
        const cached = await loadFinanceCache(cacheName, gymId);
        if (cached?.data) {
          setData((prev) => ({ ...prev, [tab]: cached.data }));
          setSavedAt((prev) => ({ ...prev, [tab]: cached.savedAt }));
        } else {
          showToast('Could not reach the server. Check your connection.', 'error');
        }
      } finally {
        if (myReq === reqId.current) setLoading(false);
      }
    },
    [allowed, getDateParams, brandFilter, gymId, showToast]
  );

  useEffect(() => {
    fetchTab(activeTab);
  }, [activeTab, preset, customFrom, customTo, brandFilter, fetchTab]);

  const onRefresh = async () => {
    setRefreshing(true);
    await fetchTab(activeTab);
    setRefreshing(false);
  };

  // Export: same 12 "sheets" as web, written as one sectioned CSV and shared.
  const exportCsv = async () => {
    if (exporting) return;
    setExporting(true);
    showToast('Preparing export...', 'info');
    try {
      const { date_from, date_to } = getDateParams();
      const qs = new URLSearchParams({ date_from, date_to });
      const [m, r, e, p, pr] = await Promise.all([
        api.get(`/api/analytics/members?${qs}`),
        api.get(`/api/analytics/revenue?${qs}`),
        api.get(`/api/analytics/expenses?${qs}`),
        api.get('/api/analytics/pending'),
        api.get(`/api/analytics/protein?${qs}`),
      ]);
      if (![m, r, e, p, pr].some((x) => x.ok)) throw new Error('offline');
      const parts = [];
      if (m.ok) {
        parts.push(sheetToCsv('Member Status', m.data.statusData));
        parts.push(sheetToCsv('Member Plans', m.data.planData));
        parts.push(sheetToCsv('Member Growth', m.data.monthlyGrowth));
      }
      if (r.ok) {
        parts.push(sheetToCsv('Revenue by Type', r.data.revenueByType));
        parts.push(sheetToCsv('Revenue by Payment', r.data.revenueByPayment));
        parts.push(sheetToCsv('Monthly Revenue', r.data.monthlyRevenue));
      }
      if (e.ok) {
        parts.push(sheetToCsv('Expenses by Category', e.data.categoryData));
        parts.push(sheetToCsv('Monthly Expenses', e.data.monthlyExpenses));
      }
      if (p.ok) {
        parts.push(sheetToCsv('Top Defaulters', p.data.topDefaulters));
        parts.push(sheetToCsv('Pending Aging', p.data.agingData));
      }
      if (pr.ok) {
        parts.push(sheetToCsv('Protein Brands', pr.data.brandData));
        parts.push(sheetToCsv('Low Stock', pr.data.lowStockItems));
      }
      const uri = `${FileSystem.cacheDirectory}Analytics_Report_${ymd(new Date())}.csv`;
      await FileSystem.writeAsStringAsync(uri, parts.join('\n'), { encoding: FileSystem.EncodingType.UTF8 });
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(uri, { mimeType: 'text/csv', dialogTitle: 'Analytics report' });
        showToast('Report ready', 'success');
      } else {
        showToast('Sharing is not available on this device', 'error');
      }
    } catch (_) {
      showToast('Export failed (needs a connection)', 'error');
    } finally {
      setExporting(false);
    }
  };

  const Kpis = ({ items, prefix }) => (
    <View style={styles.kpiRow}>
      {items.map((k) => (
        <KpiCard key={k.label} testID={`${prefix}-${k.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`} {...k} />
      ))}
    </View>
  );

  const renderMembers = (m) => {
    if (m.total === 0) return <EmptyChart />;
    return (
      <View>
        <Kpis
          prefix="analytics-members-kpi"
          items={[
            { label: 'Total Members', value: num(m.total) },
            { label: 'Active', value: num(m.active), color: colors.success },
            { label: 'New This Period', value: num(m.newThisMonth), color: colors.info },
            { label: 'Retention Rate', value: `${m.retentionRate}%`, color: colors.primary },
          ]}
        />
        <ChartCard title="Status Breakdown" testID="analytics-members-status">
          <ProportionBar data={m.statusData || []} />
        </ChartCard>
        <ChartCard title="Gender Split" testID="analytics-members-gender">
          <ProportionBar data={m.genderData || []} />
        </ChartCard>
        <ChartCard title="Age Groups" testID="analytics-members-age">
          <ColumnChart data={m.ageGroups || []} series={[{ key: 'value', label: 'Members', color: CHART_COLORS[0] }]} />
        </ChartCard>
        <ChartCard title="Monthly New Members (Last 6 Months)" testID="analytics-members-growth">
          <ColumnChart data={m.monthlyGrowth || []} labelKey="month" series={[{ key: 'members', label: 'New Members', color: CHART_COLORS[0] }]} />
        </ChartCard>
        <View style={styles.kpiRow}>
          <KpiCard label={`Plan Expiry Alert${m.expiryAlertDays ? ` (${m.expiryAlertDays} Days)` : ''}`} value={num(m.expiringIn7Days)} color={colors.warning} testID="analytics-members-expiry-alert" />
          <KpiCard label={`Plan Expiry Grace${m.expiryGraceDays ? ` (${m.expiryGraceDays} Days)` : ''}`} value={num(m.expiringIn30Days)} color={colors.info} testID="analytics-members-expiry-grace" />
        </View>
      </View>
    );
  };

  const renderRevenue = (r) => {
    if (r.transactionCount === 0) return <EmptyChart />;
    const growthOk = parseFloat(r.revenueGrowth) >= 0;
    return (
      <View>
        <Kpis
          prefix="analytics-revenue-kpi"
          items={[
            { label: 'Total Revenue', value: fmtInr(r.total), color: colors.success },
            { label: 'This Month', value: fmtInr(r.thisMonth), color: colors.info },
            { label: 'Avg Transaction', value: fmtInr(r.avgTransaction), color: colors.primary },
            { label: 'Growth (vs prev)', value: `${r.revenueGrowth}%`, color: growthOk ? colors.success : colors.danger },
          ]}
        />
        <ChartCard title="Revenue by Type" testID="analytics-revenue-type">
          <ProportionBar data={r.revenueByType || []} valueFormatter={fmtInr} />
        </ChartCard>
        <ChartCard title="Payment Modes" testID="analytics-revenue-payment">
          <ColumnChart data={r.revenueByPayment || []} series={[{ key: 'value', label: 'Amount', color: CHART_COLORS[1] }]} valueFormatter={fmtInr} />
        </ChartCard>
        <ChartCard title="Monthly Revenue (Last 6 Months)" testID="analytics-revenue-monthly">
          <ColumnChart data={r.monthlyRevenue || []} labelKey="month" series={[{ key: 'revenue', label: 'Revenue', color: CHART_COLORS[1] }]} valueFormatter={fmtInr} />
        </ChartCard>
      </View>
    );
  };

  const renderProtein = (p) => (
    <View>
      <Kpis
        prefix="analytics-protein-kpi"
        items={[
          { label: 'Total Products', value: num(p.totalProducts) },
          { label: 'Stock Value', value: fmtInr(p.totalStockValue), color: colors.primary },
          { label: 'Low Stock Items', value: num(p.lowStockCount), color: num(p.lowStockCount) > 0 ? colors.danger : colors.success },
          { label: 'Avg Margin', value: `${num(p.avgMargin).toFixed(1)}%`, color: colors.info },
        ]}
      />
      <ChartCard title="By Brand" testID="analytics-protein-brand">
        <ColumnChart data={p.brandData || []} series={[{ key: 'products', label: 'Products', color: CHART_COLORS[2] }]} />
      </ChartCard>
      <ChartCard title="Low Stock Alert" testID="analytics-protein-lowstock">
        {(p.lowStockItems || []).length === 0 ? (
          <Text style={{ color: colors.success, fontWeight: '600' }}>All stock levels are adequate</Text>
        ) : (
          p.lowStockItems.map((item, i) => (
            <View key={i} style={[styles.listRow, { borderBottomColor: theme.colors.border }]}>
              <Text style={[styles.listName, { color: theme.colors.text }]} numberOfLines={1}>{item.name}</Text>
              <Text style={{ fontWeight: '800', color: item.quantity === 0 ? colors.danger : colors.warning }}>
                {item.quantity} left
              </Text>
            </View>
          ))
        )}
      </ChartCard>
    </View>
  );

  const renderExpenses = (e) => {
    if (!e.categoryData || e.categoryData.length === 0) return <EmptyChart />;
    const sorted = [...e.categoryData].sort((a, b) => b.value - a.value);
    return (
      <View>
        <Kpis
          prefix="analytics-expenses-kpi"
          items={[
            { label: 'Total Expenses', value: fmtInr(e.total), color: colors.danger },
            { label: 'This Month', value: fmtInr(e.thisMonth), color: colors.warning },
            { label: 'Net Profit', value: fmtInr(e.netProfit), color: e.netProfit >= 0 ? colors.success : colors.danger },
            { label: 'Profit Margin', value: `${e.profitMargin}%`, color: e.profitMargin >= 0 ? colors.primary : colors.danger },
          ]}
        />
        <ChartCard title="Expenses Category Breakdown" testID="analytics-expenses-category">
          <ProportionBar data={sorted} valueFormatter={fmtInr} />
        </ChartCard>
        <ChartCard title="Revenue vs Expenses (Last 6 Months)" testID="analytics-expenses-monthly">
          <ColumnChart
            data={e.monthlyExpenses || []}
            labelKey="month"
            series={[
              { key: 'revenue', label: 'Revenue', color: '#10b981' },
              { key: 'expenses', label: 'Expenses', color: '#f43f5e' },
            ]}
            valueFormatter={fmtInr}
          />
        </ChartCard>
      </View>
    );
  };

  const renderPending = (p) => (
    <View>
      <Kpis
        prefix="analytics-pending-kpi"
        items={[
          { label: 'Total Outstanding', value: fmtInr(p.total), color: colors.danger },
          { label: 'Total Invoices', value: num(p.count), color: colors.warning },
          { label: 'Overdue', value: num(p.overdueCount), color: num(p.overdueCount) > 0 ? colors.danger : colors.success },
        ]}
      />
      {p.total === 0 ? (
        <ChartCard title="Pending" testID="analytics-pending-clear">
          <Text style={{ color: colors.success, fontWeight: '700', textAlign: 'center', paddingVertical: 16 }}>No pending balances!</Text>
        </ChartCard>
      ) : (
        <>
          <ChartCard title="Aging Buckets" testID="analytics-pending-aging">
            <ColumnChart data={p.agingData || []} series={[{ key: 'amount', label: 'Outstanding', color: CHART_COLORS[3] }]} valueFormatter={fmtInr} />
          </ChartCard>
          <ChartCard title="Top Defaulters" testID="analytics-pending-defaulters">
            {(p.topDefaulters || []).length === 0 ? (
              <EmptyChart />
            ) : (
              p.topDefaulters.map((d, i) => (
                <View key={i} style={[styles.listRow, { borderBottomColor: theme.colors.border }]}>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.listName, { color: theme.colors.text }]} numberOfLines={1}>{d.name}</Text>
                    <Text style={{ color: theme.colors.textDim, fontSize: 11 }}>{d.invoices} invoice(s)</Text>
                  </View>
                  <Text style={{ fontWeight: '800', color: colors.danger }}>{fmtInr(d.outstanding)}</Text>
                </View>
              ))
            )}
          </ChartCard>
        </>
      )}
    </View>
  );

  const renderers = { members: renderMembers, revenue: renderRevenue, protein: renderProtein, expenses: renderExpenses, pending: renderPending };
  const current = data[activeTab];
  const brandOptions = [{ label: 'All Brands', value: 'all' }, ...((data.protein?.brandData || []).map((b) => ({ label: b.name, value: b.name })))];

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]} testID="analytics-screen">
      <Header title="Analytics" onOpenDrawer={() => setIsDrawerOpen(true)} />
      <MobileDrawer isOpen={isDrawerOpen} onClose={() => setIsDrawerOpen(false)} navigation={navigation} currentRoute="Analytics" />

      {!allowed ? (
        <AccessDenied title="You do not have access to Analytics" />
      ) : (
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
        >
          <View style={styles.actionsRow}>
            <TouchableOpacity testID="analytics-refresh-btn" onPress={() => fetchTab(activeTab)} style={[styles.actionBtn, { backgroundColor: theme.colors.surfaceElevated }]}>
              <Ionicons name="refresh" size={14} color={theme.colors.text} />
              <Text style={[styles.actionText, { color: theme.colors.text }]}>Refresh</Text>
            </TouchableOpacity>
            <TouchableOpacity testID="analytics-export-btn" onPress={exportCsv} disabled={exporting} style={[styles.actionBtn, { backgroundColor: colors.primary, opacity: exporting ? 0.6 : 1 }]}>
              <Ionicons name="download-outline" size={14} color="#fff" />
              <Text style={[styles.actionText, { color: '#fff' }]}>{exporting ? 'Exporting...' : 'Export CSV'}</Text>
            </TouchableOpacity>
          </View>

          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
            {PRESETS.map((p) => (
              <TouchableOpacity
                key={p.value}
                testID={`analytics-preset-${p.value}`}
                onPress={() => setPreset(p.value)}
                style={[styles.chip, { backgroundColor: preset === p.value ? colors.primary : theme.colors.surfaceElevated }]}
              >
                <Text style={{ fontSize: 12, fontWeight: '700', color: preset === p.value ? '#fff' : theme.colors.textMuted }}>{p.label}</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>

          {preset === 'custom' && (
            <View style={styles.customRow}>
              <DateField containerStyle={{ flex: 1 }} label="From" value={customFrom} onChange={setCustomFrom} maximumDate={customTo} testID="analytics-date-from" />
              <View style={{ width: 10 }} />
              <DateField containerStyle={{ flex: 1 }} label="To" value={customTo} onChange={setCustomTo} minimumDate={customFrom} testID="analytics-date-to" />
            </View>
          )}

          {activeTab === 'protein' && (data.protein?.brandData || []).length > 0 && (
            <SelectField label="Brand" value={brandFilter} options={brandOptions} onChange={setBrandFilter} testID="analytics-brand-filter" />
          )}

          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabRow}>
            {TABS.map((t) => (
              <TouchableOpacity
                key={t.id}
                testID={`analytics-tab-${t.id}`}
                onPress={() => setActiveTab(t.id)}
                style={[styles.tab, { backgroundColor: activeTab === t.id ? theme.colors.card : 'transparent', borderColor: activeTab === t.id ? colors.primary : 'transparent' }]}
              >
                <Ionicons name={t.icon} size={14} color={activeTab === t.id ? colors.primary : theme.colors.textMuted} />
                <Text style={{ marginLeft: 6, fontSize: 12, fontWeight: '700', color: activeTab === t.id ? colors.primary : theme.colors.textMuted }}>{t.label}</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>

          {savedAt[activeTab] ? (
            <View testID="analytics-saved-note" style={[styles.savedNote, { backgroundColor: colors.warningBg }]}>
              <Ionicons name="cloud-offline-outline" size={14} color={colors.warning} />
              <Text style={{ marginLeft: 6, color: colors.warning, fontSize: 12, flex: 1 }}>
                Saved data from {format(new Date(savedAt[activeTab]), 'dd MMM yyyy, h:mm a')} (offline)
              </Text>
            </View>
          ) : null}

          {!current ? (
            loading ? <ActivityIndicator style={{ marginTop: 40 }} color={colors.primary} testID="analytics-loading" /> : <EmptyChart text="No data yet. Pull to refresh." />
          ) : (
            <View style={{ opacity: loading ? 0.5 : 1 }}>{renderers[activeTab](current)}</View>
          )}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { padding: 16, paddingBottom: 48 },
  actionsRow: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginBottom: 12 },
  actionBtn: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10, gap: 6 },
  actionText: { fontSize: 12, fontWeight: '700' },
  chipRow: { gap: 8, paddingBottom: 12 },
  chip: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999 },
  customRow: { flexDirection: 'row', marginBottom: 8 },
  tabRow: { gap: 6, paddingBottom: 12 },
  tab: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10, borderWidth: 1 },
  savedNote: { flexDirection: 'row', alignItems: 'center', padding: 10, borderRadius: 10, marginBottom: 12 },
  kpiRow: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' },
  listRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  listName: { flex: 1, fontSize: 13, fontWeight: '600' },
});
