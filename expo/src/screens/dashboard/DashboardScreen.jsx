import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  RefreshControl,
  TouchableOpacity,
  ActivityIndicator,
  Linking,
  Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { api } from '../../services/api';
import Header from '../../components/Header';
import StatCard from '../../components/StatCard';
import GlobalSearchBar from '../../components/GlobalSearchBar';
import DashboardKpis from '../../components/dashboard/DashboardKpis';
import IncomeExpenseFlow from '../../components/dashboard/IncomeExpenseFlow';
import RevenueGrowthChart from '../../components/dashboard/RevenueGrowthChart';
import Badge from '../../components/Badge';
import MobileDrawer from '../../components/MobileDrawer';
import { colors } from '../../theme/colors';

export default function DashboardScreen({ navigation }) {
  const { theme } = useTheme();
  const { currentUser, userRole, gymInfo, gymId } = useAuth();
  const { showToast } = useToast();

  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // Dashboard Stats State
  const [stats, setStats] = useState({
    activeMembers: 0,
    expiringToday: 0,
    expiringThisWeek: 0,
    todayCollection: 0,
    weekCollection: 0,
    monthCollection: 0,
    pendingBalance: 0,
    todayExpenses: 0,
    monthExpenses: 0,
    netProfit: 0,
    lowStockItems: 0,
  });

  // Action Required Alerts State
  const [alerts, setAlerts] = useState([]);
  const [stockAlerts, setStockAlerts] = useState({ lowStock: [], expiring: [] });
  const [alertFilter, setAlertFilter] = useState('ALL'); // 'ALL' | 'EXPIRING' | 'STOCK' | 'OVERDUE'
  const [stockSubView, setStockSubView] = useState('ALL'); // 'ALL' | 'LOW_STOCK' | 'EXPIRING'
  const [statsForbidden, setStatsForbidden] = useState(false);
  const [alertsForbidden, setAlertsForbidden] = useState(false);
  const hasLoadedRef = useRef(false);

  const formatStockExpiryStatus = (daysToExpiry) => {
    const days = Number(daysToExpiry);
    if (days < 0) return `Expired ${Math.abs(days)} days ago`;
    if (days === 0) return 'Expires today';
    return `In ${days} days`;
  };

  const isStaff = userRole === 'STAFF';
  const hasBranchAccess =
    !isStaff || (Array.isArray(currentUser?.branches) && currentUser.branches.length > 0);
  const canViewStats = Boolean(userRole) && !isStaff;
  const canViewAlerts = Boolean(userRole) && (!isStaff || hasBranchAccess);
  const canViewStockAlerts = Boolean(userRole) && !isStaff;
  const canAddExpense = Boolean(userRole) && !isStaff;

  // Format currency helper (Indian Rupee default for EZTRACK)
  const formatCurrency = (amount) => {
    const num = Number(amount) || 0;
    return `₹${num.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
  };

  // Fetch Dashboard data
  const fetchData = useCallback(
    async (isPullToRefresh = false) => {
      if (!userRole) return;
      if (!canViewStats && !canViewAlerts) {
        setStatsForbidden(true);
        setAlertsForbidden(true);
        setAlerts([]);
        setLoading(false);
        setRefreshing(false);
        return;
      }
      try {
        if (!isPullToRefresh && !hasLoadedRef.current) {
          setLoading(true);
        }

        // Fetch only endpoints the current role can access
        const [statsRes, alertsRes, stockRes] = await Promise.all([
          canViewStats ? api.get('/api/dashboard/stats') : Promise.resolve(null),
          canViewAlerts ? api.get('/api/dashboard/alerts') : Promise.resolve(null),
          canViewStockAlerts ? api.get('/api/dashboard/stock-alerts') : Promise.resolve(null),
        ]);

        if (!canViewStats) {
          setStatsForbidden(true);
        } else if (statsRes?.status === 403) {
          setStatsForbidden(true);
        } else if (statsRes?.ok && statsRes.data) {
          setStatsForbidden(false);
          setStats(statsRes.data);
          hasLoadedRef.current = true;
        }

        const stockData = canViewStockAlerts && stockRes?.ok && stockRes.data ? stockRes.data : null;
        const lowStockList = Array.isArray(stockData?.lowStock) ? stockData.lowStock : [];
        const expiringList = Array.isArray(stockData?.expiring) ? stockData.expiring : [];
        if (stockData) {
          setStockAlerts({ lowStock: lowStockList, expiring: expiringList });
          hasLoadedRef.current = true;
        } else if (!canViewStockAlerts || stockRes?.status === 403) {
          setStockAlerts({ lowStock: [], expiring: [] });
        }

        const lotStockAlerts = stockData
          ? [
              ...lowStockList.map((ls) => ({
                id: `low-${ls.lotId || ls.productName}`,
                type: 'low_stock',
                severity: 'high',
                productName: ls.productName,
                lotNumber: ls.lotNumber,
                quantity: ls.quantity,
                threshold: ls.threshold,
                title: `${ls.productName} (Lot ${ls.lotNumber || 'N/A'}) - ${ls.quantity} left`,
                subtitle: `Threshold: ${ls.threshold}`,
                entityId: ls.lotId,
                entityType: 'low stock',
              })),
              ...expiringList.map((ex) => ({
                id: `exp-${ex.lotId || ex.productName}`,
                type: 'stock_expiry',
                severity: ex.daysToExpiry <= 3 ? 'high' : 'medium',
                productName: ex.productName,
                lotNumber: ex.lotNumber,
                quantity: ex.quantity,
                expiryDate: ex.expiryDate,
                daysToExpiry: ex.daysToExpiry,
                title: `${ex.productName} (Lot ${ex.lotNumber || 'N/A'}) - ${formatStockExpiryStatus(
                  ex.daysToExpiry
                )}`,
                subtitle: `Qty: ${ex.quantity}${ex.expiryDate ? ` • ${ex.expiryDate}` : ''}`,
                entityId: ex.lotId,
                entityType: 'stock expiry',
              })),
            ]
          : [];

        if (!canViewAlerts) {
          setAlertsForbidden(true);
          setAlerts([]);
        } else if (alertsRes?.status === 403) {
          setAlertsForbidden(true);
          setAlerts(lotStockAlerts);
        } else if (alertsRes?.ok && alertsRes.data) {
          setAlertsForbidden(false);
          hasLoadedRef.current = true;
          const rawAlerts = Array.isArray(alertsRes.data)
            ? alertsRes.data
            : alertsRes.data.alerts || alertsRes.data.data || [];

          const nonStockAlerts = isStaff
            ? rawAlerts.filter((a) => a.type !== 'low_stock' && a.type !== 'stock_expiry')
            : lotStockAlerts.length > 0
            ? rawAlerts.filter((a) => a.type !== 'low_stock' && a.type !== 'stock_expiry')
            : rawAlerts;

          setAlerts([...nonStockAlerts, ...lotStockAlerts]);
        } else if (lotStockAlerts.length > 0) {
          setAlertsForbidden(false);
          setAlerts((prev) => [
            ...prev.filter((a) => a.type !== 'low_stock' && a.type !== 'stock_expiry'),
            ...lotStockAlerts,
          ]);
        }
      } catch (err) {
        if (isPullToRefresh) {
          showToast('Failed to refresh dashboard data', 'error');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [showToast, userRole, isStaff, canViewStats, canViewAlerts, canViewStockAlerts]
  );

  useEffect(() => {
    fetchData();

    // 60-second background polling for real-time dashboard sync
    const pollInterval = setInterval(() => {
      fetchData(false);
    }, 60000);

    return () => clearInterval(pollInterval);
  }, [fetchData]);

  const onRefresh = () => {
    setRefreshing(true);
    fetchData(true);
  };

  // Filter alerts by category
  const filteredAlerts = useMemo(() => {
    if (!alerts || alerts.length === 0) return [];
    switch (alertFilter) {
      case 'EXPIRING':
        return alerts.filter(
          (a) => a.type === 'expiry' || a.entityType === 'member_expiry' || a.type === 'member_expiry'
        );
      case 'STOCK':
        return alerts.filter(
          (a) =>
            a.type === 'low_stock' ||
            a.type === 'stock_expiry' ||
            a.entityType === 'protein' ||
            a.entityType === 'low stock'
        );
      case 'OVERDUE':
        return alerts.filter(
          (a) =>
            a.type === 'overdue_balance' ||
            a.type === 'overdue' ||
            a.entityType === 'pending_balance'
        );
      case 'ALL':
      default:
        return alerts;
    }
  }, [alerts, alertFilter]);

  // Alert counts
  const counts = useMemo(() => {
    const expiringCount = alerts.filter(
      (a) => a.type === 'expiry' || a.entityType === 'member_expiry' || a.type === 'member_expiry'
    ).length;
    const stockCount = alerts.filter(
      (a) =>
        a.type === 'low_stock' ||
        a.type === 'stock_expiry' ||
        a.entityType === 'protein' ||
        a.entityType === 'low stock'
    ).length;
    const overdueCount = alerts.filter(
      (a) =>
        a.type === 'overdue_balance' ||
        a.type === 'overdue' ||
        a.entityType === 'pending_balance'
    ).length;
    return {
      all: alerts.length,
      expiring: expiringCount,
      stock: stockCount,
      overdue: overdueCount,
    };
  }, [alerts]);

  // Communication shortcuts
  const handleCall = (phone) => {
    if (!phone) return;
    Linking.openURL(`tel:${phone}`).catch(() => {
      showToast('Cannot make phone call on this device', 'error');
    });
  };

  const handleWhatsApp = (phone, name = 'Member') => {
    if (!phone) return;
    const cleanPhone = phone.replace(/[^0-9]/g, '');
    const message = encodeURIComponent(
      `Hi ${name}, this is from ${gymInfo.gymName || 'the gym'}. Your membership is due for renewal. Please let us know if you would like to continue!`
    );
    Linking.openURL(`whatsapp://send?phone=${cleanPhone}&text=${message}`).catch(() => {
      Linking.openURL(`https://wa.me/${cleanPhone}?text=${message}`).catch(() => {
        showToast('WhatsApp is not installed', 'error');
      });
    });
  };

  // Quick action navigation
  const handleQuickAction = (action) => {
    if (!navigation) return;
    const isStaff = userRole === 'STAFF';
    switch (action) {
      case 'new_member':
        navigation.navigate('Billing', { tab: 'admission' });
        break;
      case 'collect_payment':
        navigation.navigate('Billing', { tab: isStaff ? 'renewal' : 'pending' });
        break;
      case 'sell_supplement':
        navigation.navigate('Billing', { tab: 'supplement' });
        break;
      case 'add_expense':
        navigation.navigate('Finance', { action: 'add_expense' });
        break;
      default:
        break;
    }
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      {/* Header with Drawer Trigger */}
      <Header
        title="Dashboard"
        onOpenDrawer={() => setIsDrawerOpen(true)}
        rightAction={
          <TouchableOpacity
            onPress={onRefresh}
            style={styles.headerRefreshBtn}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityLabel="Refresh Dashboard"
            accessibilityRole="button"
          >
            <Ionicons
              name="refresh-outline"
              size={20}
              color={refreshing ? colors.primary : theme.colors.text}
            />
          </TouchableOpacity>
        }
      />

      {/* Navigation Mobile Drawer */}
      <MobileDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        navigation={navigation}
        currentRoute="Dashboard"
      />

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
        showsVerticalScrollIndicator={false}
      >
        <GlobalSearchBar
          navigation={navigation}
          categories={userRole === 'STAFF' ? ['Member'] : undefined}
          style={{ marginBottom: 16 }}
        />

        {/* Welcome Banner */}
        <View style={styles.welcomeBanner}>
          <View>
            <Text style={[styles.welcomeGreeting, { color: theme.colors.textMuted }]}>
              {new Date().getHours() < 12
                ? 'Good Morning'
                : new Date().getHours() < 17
                ? 'Good Afternoon'
                : 'Good Evening'}
              , {currentUser?.fullName?.split(' ')[0] || currentUser?.username || 'Admin'}
            </Text>
            <Text style={[styles.gymTitle, { color: theme.colors.text }]}>
              {gymInfo.gymName || 'EZTRACK Fitness'}
            </Text>
          </View>
          {userRole && (
            <Badge
              label={userRole}
              type={userRole === 'OWNER' ? 'primary' : 'info'}
              size="sm"
            />
          )}
        </View>

        {/* Quick Actions Bar */}
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Quick Actions</Text>
        </View>

        <View style={styles.quickActionsContainer}>
          <TouchableOpacity
            style={[
              styles.quickActionButton,
              {
                backgroundColor: theme.colors.card,
                borderColor: theme.colors.cardBorder,
              },
            ]}
            onPress={() => handleQuickAction('new_member')}
            activeOpacity={0.75}
            accessibilityRole="button"
            accessibilityLabel="New Admission"
          >
            <View style={[styles.quickActionIconWrapper, { backgroundColor: `${colors.primary}18` }]}>
              <Ionicons name="person-add" size={20} color={colors.primary} />
            </View>
            <Text style={[styles.quickActionLabel, { color: theme.colors.text }]}>
              New Admission
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[
              styles.quickActionButton,
              {
                backgroundColor: theme.colors.card,
                borderColor: theme.colors.cardBorder,
              },
            ]}
            onPress={() => handleQuickAction('collect_payment')}
            activeOpacity={0.75}
            accessibilityRole="button"
            accessibilityLabel="Collect Payment"
          >
            <View style={[styles.quickActionIconWrapper, { backgroundColor: `${colors.success}18` }]}>
              <Ionicons name="cash" size={20} color={colors.success} />
            </View>
            <Text style={[styles.quickActionLabel, { color: theme.colors.text }]}>
              Collect Payment
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[
              styles.quickActionButton,
              {
                backgroundColor: theme.colors.card,
                borderColor: theme.colors.cardBorder,
              },
            ]}
            onPress={() => handleQuickAction('sell_supplement')}
            activeOpacity={0.75}
            accessibilityRole="button"
            accessibilityLabel="Sell Supplement"
          >
            <View style={[styles.quickActionIconWrapper, { backgroundColor: `${colors.warning}18` }]}>
              <Ionicons name="cube" size={20} color={colors.warning} />
            </View>
            <Text style={[styles.quickActionLabel, { color: theme.colors.text }]}>
              Sell Supplement
            </Text>
          </TouchableOpacity>

          {canAddExpense && (
            <TouchableOpacity
              style={[
                styles.quickActionButton,
                {
                  backgroundColor: theme.colors.card,
                  borderColor: theme.colors.cardBorder,
                },
              ]}
              onPress={() => handleQuickAction('add_expense')}
              activeOpacity={0.75}
              accessibilityRole="button"
              accessibilityLabel="Add Expense"
            >
              <View style={[styles.quickActionIconWrapper, { backgroundColor: `${colors.info}18` }]}>
                <Ionicons name="wallet" size={20} color={colors.info} />
              </View>
              <Text style={[styles.quickActionLabel, { color: theme.colors.text }]}>
                Add Expense
              </Text>
            </TouchableOpacity>
          )}
        </View>

        {/* Key Metrics Section */}
        {canViewStats && !statsForbidden && (
          <>
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Overview & Metrics</Text>
              {loading && <ActivityIndicator size="small" color={colors.primary} />}
            </View>

            {/* Stat Cards 2-Column Responsive Grid */}
            <View style={styles.statsGrid}>
          {/* 1. Active Members */}
          <StatCard
            title="Active Members"
            value={stats.activeMembers || 0}
            subtext="Current registered"
            type="primary"
            icon="people"
            style={styles.statGridItem}
          />

          {/* 2. Today Collection */}
          <StatCard
            title="Today Collection"
            value={formatCurrency(stats.todayCollection)}
            subtext="Cash & Online"
            type="success"
            icon="cash"
            style={styles.statGridItem}
          />

          {/* 3. Month Collection */}
          <StatCard
            title="Month Collection"
            value={formatCurrency(stats.monthCollection)}
            subtext="Current month total"
            type="success"
            icon="trending-up"
            style={styles.statGridItem}
          />

          {/* 4. Expiring Soon / Today */}
          <StatCard
            title="Expiring Soon"
            value={(stats.expiringToday || 0) + (stats.expiringThisWeek || 0)}
            subtext={`${stats.expiringToday || 0} today • ${stats.expiringThisWeek || 0} this week`}
            type={(stats.expiringToday || 0) > 0 ? 'danger' : 'warning'}
            icon="time"
            style={styles.statGridItem}
          />

          {/* 5. Pending Balance */}
          <StatCard
            title="Pending Balance"
            value={formatCurrency(stats.pendingBalance)}
            subtext="Unpaid dues"
            type="danger"
            icon="alert-circle"
            style={styles.statGridItem}
          />

          {/* 6. Net Profit */}
          <StatCard
            title="Net Profit"
            value={formatCurrency(stats.netProfit)}
            subtext={`Expenses: ${formatCurrency(stats.monthExpenses)}`}
            type="primary"
            icon="wallet"
            style={styles.statGridItem}
          />

              {/* 7. Low Stock Items */}
              <StatCard
                title="Low Stock Items"
                value={stats.lowStockItems || 0}
                subtext="Supplements below minimum"
                type={(stats.lowStockItems || 0) > 0 ? 'warning' : 'primary'}
                icon="cube"
                style={[styles.statGridItem, { minWidth: '100%' }]}
              />
            </View>

            <DashboardKpis gymId={gymId} />
            <IncomeExpenseFlow gymId={gymId} />
            <RevenueGrowthChart gymId={gymId} />
          </>
        )}

        {/* Action Required Section */}
        {canViewAlerts && !alertsForbidden && (
          <>
            <View style={[styles.sectionHeader, { marginTop: 24 }]}>
              <View style={styles.sectionTitleRow}>
                <Ionicons name="notifications" size={18} color={colors.warning} style={{ marginRight: 6 }} />
                <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Action Required</Text>
              </View>
              {alerts.length > 0 && (
                <Badge label={`${alerts.length} Tasks`} type="warning" size="sm" />
              )}
            </View>

            {/* Alert Category Filter Pills */}
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterPillsContainer}
            >
              <TouchableOpacity
                style={[
                  styles.pillButton,
                  {
                    backgroundColor: alertFilter === 'ALL' ? colors.primary : theme.colors.card,
                    borderColor: alertFilter === 'ALL' ? colors.primary : theme.colors.border,
                  },
                ]}
                onPress={() => setAlertFilter('ALL')}
                activeOpacity={0.8}
              >
                <Text
                  style={[
                    styles.pillText,
                    { color: alertFilter === 'ALL' ? colors.white : theme.colors.textMuted },
                  ]}
                >
                  All ({counts.all})
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[
                  styles.pillButton,
                  {
                    backgroundColor: alertFilter === 'EXPIRING' ? colors.primary : theme.colors.card,
                    borderColor: alertFilter === 'EXPIRING' ? colors.primary : theme.colors.border,
                  },
                ]}
                onPress={() => setAlertFilter('EXPIRING')}
                activeOpacity={0.8}
              >
                <Text
                  style={[
                    styles.pillText,
                    { color: alertFilter === 'EXPIRING' ? colors.white : theme.colors.textMuted },
                  ]}
                >
                  Expiries ({counts.expiring})
                </Text>
              </TouchableOpacity>

              {canViewStockAlerts && (
                <TouchableOpacity
                  testID="dashboard-filter-stock"
                  style={[
                    styles.pillButton,
                    {
                      backgroundColor: alertFilter === 'STOCK' ? colors.primary : theme.colors.card,
                      borderColor: alertFilter === 'STOCK' ? colors.primary : theme.colors.border,
                    },
                  ]}
                  onPress={() => setAlertFilter('STOCK')}
                  activeOpacity={0.8}
                >
                  <Text
                    style={[
                      styles.pillText,
                      { color: alertFilter === 'STOCK' ? colors.white : theme.colors.textMuted },
                    ]}
                  >
                    Stock Alerts ({counts.stock})
                  </Text>
                </TouchableOpacity>
              )}

              <TouchableOpacity
                style={[
                  styles.pillButton,
                  {
                    backgroundColor: alertFilter === 'OVERDUE' ? colors.primary : theme.colors.card,
                    borderColor: alertFilter === 'OVERDUE' ? colors.primary : theme.colors.border,
                  },
                ]}
                onPress={() => setAlertFilter('OVERDUE')}
                activeOpacity={0.8}
              >
                <Text
                  style={[
                    styles.pillText,
                    { color: alertFilter === 'OVERDUE' ? colors.white : theme.colors.textMuted },
                  ]}
                >
                  Overdue ({counts.overdue})
                </Text>
              </TouchableOpacity>
            </ScrollView>

            {/* Alerts List */}
            <View style={styles.alertsContainer}>
          {alertFilter === 'STOCK' && canViewStockAlerts ? (
            <View testID="dashboard-stock-alerts-section" style={styles.stockAlertsWrapper}>
              {/* Separate view switcher for Low Stock vs Expiring Soon */}
              <View style={styles.stockSubViewRow}>
                <TouchableOpacity
                  testID="stock-view-all"
                  onPress={() => setStockSubView('ALL')}
                  style={[
                    styles.stockSubPill,
                    {
                      backgroundColor:
                        stockSubView === 'ALL' ? colors.primaryMuted : theme.colors.card,
                      borderColor:
                        stockSubView === 'ALL' ? colors.primary : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.stockSubPillText,
                      {
                        color:
                          stockSubView === 'ALL' ? colors.primary : theme.colors.textMuted,
                      },
                    ]}
                  >
                    All ({stockAlerts.lowStock.length + stockAlerts.expiring.length})
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  testID="stock-view-low"
                  onPress={() => setStockSubView('LOW_STOCK')}
                  style={[
                    styles.stockSubPill,
                    {
                      backgroundColor:
                        stockSubView === 'LOW_STOCK' ? colors.dangerBg : theme.colors.card,
                      borderColor:
                        stockSubView === 'LOW_STOCK' ? colors.danger : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.stockSubPillText,
                      {
                        color:
                          stockSubView === 'LOW_STOCK' ? colors.danger : theme.colors.textMuted,
                      },
                    ]}
                  >
                    Low Stock ({stockAlerts.lowStock.length})
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  testID="stock-view-expiring"
                  onPress={() => setStockSubView('EXPIRING')}
                  style={[
                    styles.stockSubPill,
                    {
                      backgroundColor:
                        stockSubView === 'EXPIRING' ? colors.warningBg : theme.colors.card,
                      borderColor:
                        stockSubView === 'EXPIRING' ? colors.warning : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.stockSubPillText,
                      {
                        color:
                          stockSubView === 'EXPIRING' ? colors.warning : theme.colors.textMuted,
                      },
                    ]}
                  >
                    Expiring Soon ({stockAlerts.expiring.length})
                  </Text>
                </TouchableOpacity>
              </View>

              {stockAlerts.lowStock.length === 0 && stockAlerts.expiring.length === 0 ? (
                <View
                  testID="stock-alerts-empty"
                  style={[
                    styles.emptyAlertsCard,
                    {
                      backgroundColor: theme.colors.card,
                      borderColor: theme.colors.cardBorder,
                    },
                  ]}
                >
                  <View style={[styles.emptyIconBadge, { backgroundColor: `${colors.success}15` }]}>
                    <Ionicons name="cube-outline" size={32} color={colors.success} />
                  </View>
                  <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                    No stock alerts
                  </Text>
                  <Text style={[styles.emptySub, { color: theme.colors.textDim }]}>
                    Stocks and expiries are looking good.
                  </Text>
                </View>
              ) : (
                <>
                  {(stockSubView === 'ALL' || stockSubView === 'LOW_STOCK') && (
                    <View testID="stock-low-section" style={styles.stockGroup}>
                      <View style={styles.stockGroupHeader}>
                        <Ionicons name="warning-outline" size={16} color={colors.danger} />
                        <Text style={[styles.stockGroupTitle, { color: colors.danger }]}>
                          Low Stock Supplements ({stockAlerts.lowStock.length})
                        </Text>
                      </View>
                      {stockAlerts.lowStock.length > 0 ? (
                        stockAlerts.lowStock.map((lot, idx) => (
                          <View
                            key={lot.lotId || `low-${idx}`}
                            testID={`stock-low-card-${lot.lotId || idx}`}
                            style={[
                              styles.alertCard,
                              {
                                backgroundColor: theme.colors.card,
                                borderColor: 'rgba(239, 68, 68, 0.28)',
                              },
                            ]}
                          >
                            <View style={styles.stockCardRow}>
                              <View style={{ flex: 1, marginRight: 10 }}>
                                <Text
                                  style={[styles.alertTitle, { color: theme.colors.text }]}
                                  numberOfLines={2}
                                >
                                  {lot.productName}
                                </Text>
                                <Text style={[styles.stockMetaText, { color: theme.colors.textDim }]}>
                                  Lot: {lot.lotNumber || 'N/A'}
                                </Text>
                              </View>
                              <View style={{ alignItems: 'flex-end' }}>
                                <Text style={[styles.stockHighlightVal, { color: colors.danger }]}>
                                  {lot.quantity} left
                                </Text>
                                <Text style={[styles.stockMetaText, { color: theme.colors.textDim }]}>
                                  (Threshold: {lot.threshold})
                                </Text>
                              </View>
                            </View>
                            <View style={styles.alertActionRow}>
                              <TouchableOpacity
                                style={[styles.miniBtn, { backgroundColor: `${colors.warning}18` }]}
                                onPress={() => navigation?.navigate('Supplements')}
                                activeOpacity={0.7}
                              >
                                <Ionicons name="cube" size={14} color={colors.warning} />
                                <Text style={[styles.miniBtnText, { color: colors.warning }]}>
                                  Restock Inventory
                                </Text>
                              </TouchableOpacity>
                            </View>
                          </View>
                        ))
                      ) : (
                        <View
                          testID="stock-low-empty"
                          style={[
                            styles.splitEmptyCard,
                            {
                              backgroundColor: theme.colors.card,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Text style={[styles.splitEmptyText, { color: theme.colors.textDim }]}>
                            No low stock items
                          </Text>
                        </View>
                      )}
                    </View>
                  )}

                  {(stockSubView === 'ALL' || stockSubView === 'EXPIRING') && (
                    <View testID="stock-expiring-section" style={styles.stockGroup}>
                      <View style={styles.stockGroupHeader}>
                        <Ionicons name="calendar-outline" size={16} color={colors.warning} />
                        <Text style={[styles.stockGroupTitle, { color: colors.warning }]}>
                          Expiring Soon ({stockAlerts.expiring.length})
                        </Text>
                      </View>
                      {stockAlerts.expiring.length > 0 ? (
                        stockAlerts.expiring.map((lot, idx) => (
                          <View
                            key={lot.lotId || `exp-${idx}`}
                            testID={`stock-expiring-card-${lot.lotId || idx}`}
                            style={[
                              styles.alertCard,
                              {
                                backgroundColor: theme.colors.card,
                                borderColor: 'rgba(245, 158, 11, 0.28)',
                              },
                            ]}
                          >
                            <View style={styles.stockCardRow}>
                              <View style={{ flex: 1, marginRight: 10 }}>
                                <Text
                                  style={[styles.alertTitle, { color: theme.colors.text }]}
                                  numberOfLines={2}
                                >
                                  {lot.productName}
                                </Text>
                                <Text style={[styles.stockMetaText, { color: theme.colors.textDim }]}>
                                  Lot: {lot.lotNumber || 'N/A'} • Qty: {lot.quantity}
                                </Text>
                              </View>
                              <View style={{ alignItems: 'flex-end' }}>
                                <Text style={[styles.stockHighlightVal, { color: colors.warning }]}>
                                  {formatStockExpiryStatus(lot.daysToExpiry)}
                                </Text>
                                <Text style={[styles.stockMetaText, { color: theme.colors.textMuted }]}>
                                  {lot.expiryDate || '-'}
                                </Text>
                              </View>
                            </View>
                            <View style={styles.alertActionRow}>
                              <TouchableOpacity
                                style={[styles.miniBtn, { backgroundColor: `${colors.warning}18` }]}
                                onPress={() => navigation?.navigate('Supplements')}
                                activeOpacity={0.7}
                              >
                                <Ionicons name="cube" size={14} color={colors.warning} />
                                <Text style={[styles.miniBtnText, { color: colors.warning }]}>
                                  Restock Inventory
                                </Text>
                              </TouchableOpacity>
                            </View>
                          </View>
                        ))
                      ) : (
                        <View
                          testID="stock-expiring-empty"
                          style={[
                            styles.splitEmptyCard,
                            {
                              backgroundColor: theme.colors.card,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Text style={[styles.splitEmptyText, { color: theme.colors.textDim }]}>
                            No items expiring soon
                          </Text>
                        </View>
                      )}
                    </View>
                  )}
                </>
              )}
            </View>
          ) : filteredAlerts.length > 0 ? (
            filteredAlerts.map((alert, index) => {
              const isExpiry =
                alert.type === 'expiry' ||
                alert.entityType === 'member_expiry' ||
                alert.type === 'member_expiry';
              const isStock =
                alert.type === 'low_stock' ||
                alert.type === 'stock_expiry' ||
                alert.entityType === 'protein' ||
                alert.entityType === 'low stock';
              const isOverdue =
                alert.type === 'overdue_balance' ||
                alert.type === 'overdue' ||
                alert.entityType === 'pending_balance';

              const badgeType =
                alert.severity === 'high' || isOverdue
                  ? 'danger'
                  : isExpiry
                  ? 'warning'
                  : 'info';

              return (
                <View
                  key={alert.id || alert.entityId || `alert-${index}`}
                  style={[
                    styles.alertCard,
                    {
                      backgroundColor: theme.colors.card,
                      borderColor: theme.colors.cardBorder,
                    },
                  ]}
                >
                  <View style={styles.alertCardHeader}>
                    <View style={styles.alertIconAndTitle}>
                      <View
                        style={[
                          styles.alertIconBadge,
                          {
                            backgroundColor:
                              badgeType === 'danger'
                                ? `${colors.danger}15`
                                : badgeType === 'warning'
                                ? `${colors.warning}15`
                                : `${colors.primary}15`,
                          },
                        ]}
                      >
                        <Ionicons
                          name={
                            isExpiry
                              ? 'time'
                              : isStock
                              ? 'cube'
                              : isOverdue
                              ? 'alert-circle'
                              : 'notifications'
                          }
                          size={18}
                          color={
                            badgeType === 'danger'
                              ? colors.danger
                              : badgeType === 'warning'
                              ? colors.warning
                              : colors.primary
                          }
                        />
                      </View>
                      <View style={styles.alertInfo}>
                        <Text
                          style={[styles.alertTitle, { color: theme.colors.text }]}
                          numberOfLines={2}
                        >
                          {alert.title || alert.message || 'Notification'}
                        </Text>
                        <Text style={[styles.alertSub, { color: theme.colors.textDim }]}>
                          {alert.entityType ? alert.entityType.replace(/_/g, ' ') : 'Attention required'}
                        </Text>
                        {alert.subtitle ? (
                          <Text style={[styles.stockMetaText, { color: theme.colors.textMuted }]}>
                            {alert.subtitle}
                          </Text>
                        ) : null}
                      </View>
                    </View>

                    <Badge
                      label={alert.severity === 'high' ? 'High' : 'Notice'}
                      type={badgeType}
                      size="sm"
                    />
                  </View>

                  {/* Quick Action Button for Alert */}
                  <View style={styles.alertActionRow}>
                    {isExpiry && (
                      <View style={styles.alertActionButtonsGroup}>
                        {alert.phone && (
                          <>
                            <TouchableOpacity
                              style={[styles.miniBtn, { backgroundColor: `${colors.info}18` }]}
                              onPress={() => handleCall(alert.phone)}
                              activeOpacity={0.7}
                            >
                              <Ionicons name="call" size={14} color={colors.info} />
                              <Text style={[styles.miniBtnText, { color: colors.info }]}>Call</Text>
                            </TouchableOpacity>

                            <TouchableOpacity
                              style={[styles.miniBtn, { backgroundColor: `${colors.success}18` }]}
                              onPress={() => handleWhatsApp(alert.phone, alert.name)}
                              activeOpacity={0.7}
                            >
                              <Ionicons name="logo-whatsapp" size={14} color={colors.success} />
                              <Text style={[styles.miniBtnText, { color: colors.success }]}>WhatsApp</Text>
                            </TouchableOpacity>
                          </>
                        )}
                        {userRole !== 'STAFF' && (
                          <TouchableOpacity
                            style={[styles.miniBtn, { backgroundColor: `${colors.primary}18` }]}
                            onPress={() =>
                              navigation?.navigate('Members', {
                                search: alert.name || (alert.title ? alert.title.split(':')[0] : ''),
                              })
                            }
                            activeOpacity={0.7}
                          >
                            <Ionicons name="person" size={14} color={colors.primary} />
                            <Text style={[styles.miniBtnText, { color: colors.primary }]}>View Member</Text>
                          </TouchableOpacity>
                        )}
                      </View>
                    )}

                    {isStock && userRole !== 'STAFF' && (
                      <TouchableOpacity
                        style={[styles.miniBtn, { backgroundColor: `${colors.warning}18` }]}
                        onPress={() => navigation?.navigate('Supplements')}
                        activeOpacity={0.7}
                      >
                        <Ionicons name="cube" size={14} color={colors.warning} />
                        <Text style={[styles.miniBtnText, { color: colors.warning }]}>Restock Inventory</Text>
                      </TouchableOpacity>
                    )}

                    {isOverdue && (
                      <TouchableOpacity
                        style={[styles.miniBtn, { backgroundColor: `${colors.danger}18` }]}
                        onPress={() =>
                          navigation?.navigate('Billing', {
                            tab: userRole === 'STAFF' ? 'renewal' : 'pending',
                          })
                        }
                        activeOpacity={0.7}
                      >
                        <Ionicons name="receipt" size={14} color={colors.danger} />
                        <Text style={[styles.miniBtnText, { color: colors.danger }]}>Collect Overdue</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                </View>
              );
            })
          ) : (
            <View
              style={[
                styles.emptyAlertsCard,
                {
                  backgroundColor: theme.colors.card,
                  borderColor: theme.colors.cardBorder,
                },
              ]}
            >
              <View style={[styles.emptyIconBadge, { backgroundColor: `${colors.success}15` }]}>
                <Ionicons name="checkmark-done-circle" size={36} color={colors.success} />
              </View>
              <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                All caught up!
              </Text>
              <Text style={[styles.emptySub, { color: theme.colors.textDim }]}>
                No critical alerts or pending actions require your immediate attention.
              </Text>
            </View>
          )}
            </View>
          </>
        )}

        {/* Bottom padding */}
        <View style={{ height: 28 }} />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  headerRefreshBtn: {
    padding: 6,
    borderRadius: 8,
  },
  scrollContent: {
    paddingHorizontal: 16,
    paddingTop: 12,
  },
  welcomeBanner: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 20,
    marginTop: 4,
  },
  welcomeGreeting: {
    fontSize: 13,
    fontWeight: '500',
    marginBottom: 2,
  },
  gymTitle: {
    fontSize: 22,
    fontWeight: '800',
    letterSpacing: 0.2,
  },
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  sectionTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: 0.1,
  },
  quickActionsContainer: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 24,
  },
  quickActionButton: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    paddingHorizontal: 6,
    borderRadius: 14,
    borderWidth: 1,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.1,
    shadowRadius: 3,
    elevation: 2,
  },
  quickActionIconWrapper: {
    width: 40,
    height: 40,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 8,
  },
  quickActionLabel: {
    fontSize: 11,
    fontWeight: '600',
    textAlign: 'center',
    lineHeight: 14,
  },
  statsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    justifyContent: 'space-between',
  },
  statGridItem: {
    flexBasis: '48%',
    flexGrow: 1,
    marginBottom: 0,
  },
  filterPillsContainer: {
    flexDirection: 'row',
    gap: 8,
    paddingBottom: 12,
  },
  pillButton: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 20,
    borderWidth: 1,
  },
  pillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  alertsContainer: {
    gap: 10,
    marginTop: 4,
  },
  alertCard: {
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.1,
    shadowRadius: 3,
    elevation: 2,
  },
  alertCardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  alertIconAndTitle: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    marginRight: 10,
  },
  alertIconBadge: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
  },
  alertInfo: {
    flex: 1,
  },
  alertTitle: {
    fontSize: 14,
    fontWeight: '600',
    lineHeight: 18,
  },
  alertSub: {
    fontSize: 11,
    marginTop: 2,
    textTransform: 'capitalize',
  },
  alertActionRow: {
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(150, 150, 150, 0.15)',
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  alertActionButtonsGroup: {
    flexDirection: 'row',
    gap: 8,
    flexWrap: 'wrap',
  },
  miniBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 5,
    paddingHorizontal: 10,
    borderRadius: 8,
    gap: 5,
  },
  miniBtnText: {
    fontSize: 12,
    fontWeight: '600',
  },
  emptyAlertsCard: {
    borderRadius: 16,
    padding: 24,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  emptyIconBadge: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 4,
  },
  emptySub: {
    fontSize: 12,
    textAlign: 'center',
    lineHeight: 16,
    paddingHorizontal: 20,
  },
  stockAlertsWrapper: {
    gap: 14,
  },
  stockSubViewRow: {
    flexDirection: 'row',
    gap: 8,
    flexWrap: 'wrap',
  },
  stockSubPill: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
    borderWidth: 1,
  },
  stockSubPillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  stockGroup: {
    gap: 8,
  },
  stockGroupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 2,
  },
  stockGroupTitle: {
    fontSize: 13,
    fontWeight: '700',
  },
  stockCardRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  stockMetaText: {
    fontSize: 12,
    marginTop: 2,
  },
  stockHighlightVal: {
    fontSize: 13,
    fontWeight: '700',
  },
  splitEmptyCard: {
    borderRadius: 12,
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderWidth: 1,
    borderStyle: 'dashed',
    alignItems: 'center',
  },
  splitEmptyText: {
    fontSize: 13,
    fontWeight: '500',
  },
});
