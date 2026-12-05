import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../context/ThemeContext';
import { colors } from '../../theme/colors';
import { fmtInr } from '../charts/SimpleCharts';
import useCachedFetch from './useCachedFetch';

function Tile({ title, value, sub, color, icon, testID, onPress }) {
  const { theme } = useTheme();
  const Wrap = onPress ? TouchableOpacity : View;
  return (
    <Wrap
      testID={testID}
      onPress={onPress}
      activeOpacity={0.8}
      style={[styles.tile, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}
    >
      <Text style={[styles.value, { color }]} numberOfLines={1} adjustsFontSizeToFit>{value}</Text>
      <View style={styles.row}>
        <Ionicons name={icon} size={14} color={theme.colors.textDim} />
        <Text style={[styles.title, { color: theme.colors.textMuted }]}>{title}</Text>
      </View>
      <Text style={[styles.sub, { color: theme.colors.textDim }]}>{sub}</Text>
    </Wrap>
  );
}

/**
 * Week Collection + Today Expiry tiles (web dashboard StatItems).
 * Source: GET /api/dashboard/stats, cached per gym, refreshed every 60s like web.
 */
export default function DashboardKpis({ gymId, onPressExpiry }) {
  const { data: s } = useCachedFetch({
    url: '/api/dashboard/stats',
    cacheName: 'dash_stats',
    gymId,
    pollMs: 60000,
  });
  const week = Number(s?.weekCollection) || 0;
  const expiring = Number(s?.expiringToday) || 0;
  return (
    <View style={styles.wrap} testID="dashboard-kpis">
      <Tile
        testID="dashboard-kpi-week-collection"
        title="Week Collection"
        value={fmtInr(week)}
        sub="This Week"
        color={colors.success}
        icon="cash-outline"
      />
      <Tile
        testID="dashboard-kpi-today-expiry"
        title="Today Expiry"
        value={String(expiring)}
        sub={expiring > 0 ? 'Action Needed' : 'None today'}
        color={expiring > 0 ? colors.danger : colors.primary}
        icon="warning-outline"
        onPress={onPressExpiry}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 12 },
  tile: { width: '48.5%', borderWidth: 1, borderRadius: 14, padding: 14 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 2 },
  title: { fontSize: 10, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.5 },
  value: { fontSize: 32, fontWeight: '800', marginBottom: 6 },
  sub: { fontSize: 10, textTransform: 'uppercase', marginTop: 4, letterSpacing: 0.4 },
});
