import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { format } from 'date-fns';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../services/api';
import { loadMembersCache, filterMembers } from '../../services/membersCache';
import { loadProductsCache, filterProducts } from '../../services/catalogCache';
import { loadInvoicesCache, loadExpensesCache } from '../../services/financeCache';
import { colors } from '../../theme/colors';

const PAGE = 100;
const MAX_PAGES = 30;

const asList = (d) => (Array.isArray(d) ? d : d?.data || d?.list || []);

// Web fetchAllInvoices / fetchAllExpenses: page through everything then filter client-side.
const fetchAll = async (path) => {
  let all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await api.get(`${path}?page=${page}&page_size=${PAGE}`);
    if (!res.ok) {
      if (page === 1) throw new Error('offline');
      break;
    }
    const batch = asList(res.data);
    if (!batch.length) break;
    all = all.concat(batch);
    if (batch.length < PAGE) break;
  }
  return all;
};

const fmtDate = (v) => {
  if (!v) return '-';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '-' : format(d, 'dd MMM yyyy');
};

/** Returns { list, offline } for a category + term, same endpoints as web global search. */
export const runGlobalSearch = async (category, term, gymId) => {
  const t = term.trim();
  const lower = t.toLowerCase();
  const q = encodeURIComponent(t);
  try {
    if (category === 'Member') {
      const res = await api.get(`/api/members/?page=1&page_size=30&search=${q}`);
      if (!res.ok) throw new Error('offline');
      return { list: asList(res.data), offline: false };
    }
    if (category === 'Protein') {
      const res = await api.get(`/api/proteins/?page=1&page_size=30&search=${q}`);
      if (!res.ok) throw new Error('offline');
      return { list: asList(res.data), offline: false };
    }
    if (category === 'Expense') {
      const all = await fetchAll('/api/expenses');
      return { list: all.filter((e) => e.description?.toLowerCase().includes(lower)), offline: false };
    }
    const all = await fetchAll('/api/invoices');
    return { list: all.filter((i) => i.customerName?.toLowerCase().includes(lower)), offline: false };
  } catch (_) {
    // Offline fallback: cached lists.
    if (category === 'Member') {
      const c = await loadMembersCache();
      return { list: c?.list ? filterMembers(c.list, t).slice(0, 30) : [], offline: true };
    }
    if (category === 'Protein') {
      const c = await loadProductsCache(gymId);
      return { list: c?.list ? filterProducts(c.list, t).slice(0, 30) : [], offline: true };
    }
    if (category === 'Expense') {
      const c = await loadExpensesCache(gymId);
      return { list: (c?.list || []).filter((e) => e.description?.toLowerCase().includes(lower)), offline: true };
    }
    const c = await loadInvoicesCache(gymId);
    return { list: (c?.list || []).filter((i) => i.customerName?.toLowerCase().includes(lower)), offline: true };
  }
};

export default function SearchResultsScreen({ navigation, route }) {
  const { theme } = useTheme();
  const { gymId } = useAuth();
  const insets = useSafeAreaInsets();
  const term = route?.params?.term || '';
  const category = route?.params?.category || 'Member';

  const [loading, setLoading] = useState(true);
  const [results, setResults] = useState([]);
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      const out = await runGlobalSearch(category, term, gymId);
      if (!alive) return;
      setResults(out.list);
      setOffline(out.offline);
      setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, [category, term, gymId]);

  const goToRecord = useCallback(
    (item) => {
      if (category === 'Member') {
        navigation.navigate('MemberDetail', { memberId: item.id || item._id, member: item });
      } else if (category === 'Protein') {
        navigation.navigate('SupplementDetail', { proteinId: item.id || item._id, protein: item });
      } else if (category === 'Invoice') {
        navigation.navigate('MainTabs', {
          screen: 'Finance',
          params: { tab: 'invoices', search: item.customerName || '', invoiceId: item.id },
        });
      } else {
        navigation.navigate('MainTabs', {
          screen: 'Finance',
          params: { tab: 'expenses', search: item.description || '' },
        });
      }
    },
    [category, navigation]
  );

  const title = (item) => item.Name || item.customerName || item.description || item.ProductName || 'Unknown';

  const renderItem = ({ item, index }) => (
    <TouchableOpacity
      testID={`search-result-${index}`}
      activeOpacity={0.8}
      onPress={() => goToRecord(item)}
      style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}
    >
      <View style={styles.cardTop}>
        <View style={[styles.badge, { backgroundColor: colors.primaryMuted }]}>
          <Text style={{ color: colors.primary, fontSize: 10, fontWeight: '800', textTransform: 'uppercase' }}>{category}</Text>
        </View>
        <Text style={{ color: colors.primary, fontSize: 12, fontWeight: '600' }}>Go to Record</Text>
      </View>
      <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={2}>{title(item)}</Text>
      {category === 'Member' && (
        <>
          <Text style={[styles.meta, { color: theme.colors.textMuted }]}>ID: {item.MembershipReceiptnumber ?? '-'}</Text>
          <Text style={[styles.meta, { color: theme.colors.textMuted }]}>Phone: {item.Mobile ?? '-'}</Text>
          <Text style={[styles.meta, { color: theme.colors.textMuted }]}>Status: {item.computed_status ?? '-'}</Text>
        </>
      )}
      {category === 'Protein' && (
        <>
          <Text style={[styles.meta, { color: theme.colors.textMuted }]}>Brand: {item.Brand ?? '-'}</Text>
          <Text style={[styles.meta, { color: theme.colors.textMuted }]}>Flavor: {item.Flavour ?? '-'}</Text>
          <Text style={[styles.meta, { color: theme.colors.textMuted }]}>Stock: {item.Quantity ?? '-'}</Text>
        </>
      )}
      {category === 'Invoice' && (
        <>
          <Text style={[styles.meta, { color: theme.colors.textMuted }]}>Invoice #: {item.id ? String(item.id).substring(0, 8) : '-'}</Text>
          <Text style={[styles.meta, { color: theme.colors.textMuted }]}>Amount: {'₹'}{item.total}</Text>
          <Text style={[styles.meta, { color: theme.colors.textMuted }]}>Date: {fmtDate(item.invoiceDate)}</Text>
        </>
      )}
      {category === 'Expense' && (
        <>
          <Text style={[styles.meta, { color: theme.colors.textMuted }]}>Category: {item.category ?? '-'}</Text>
          <Text style={[styles.meta, { color: theme.colors.textMuted }]}>Amount: {'₹'}{item.amount}</Text>
          <Text style={[styles.meta, { color: theme.colors.textMuted }]}>Date: {fmtDate(item.date)}</Text>
        </>
      )}
    </TouchableOpacity>
  );

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]} testID="search-results-screen">
      <View style={[styles.header, { backgroundColor: theme.colors.surface, borderBottomColor: theme.colors.border, paddingTop: insets.top + 12 }]}>
        <TouchableOpacity testID="search-results-back" onPress={() => navigation.goBack()} hitSlop={10}>
          <Ionicons name="arrow-back" size={22} color={theme.colors.text} />
        </TouchableOpacity>
        <View style={{ marginLeft: 12, flex: 1 }}>
          <Text style={[styles.h1, { color: theme.colors.text }]}>Search Results</Text>
          <Text testID="search-results-count" style={{ color: theme.colors.textMuted, fontSize: 12 }}>
            {loading ? 'Searching...' : `Found ${results.length} results in ${category} for "${term}"`}
          </Text>
        </View>
      </View>
      {offline && !loading ? (
        <View testID="search-results-offline-note" style={[styles.note, { backgroundColor: colors.warningBg }]}>
          <Ionicons name="cloud-offline-outline" size={14} color={colors.warning} />
          <Text style={{ color: colors.warning, fontSize: 12, marginLeft: 6 }}>Offline: searching saved data</Text>
        </View>
      ) : null}
      {loading ? (
        <ActivityIndicator style={{ marginTop: 40 }} color={colors.primary} testID="search-results-loading" />
      ) : (
        <FlatList
          data={results}
          keyExtractor={(item, i) => String(item.id || item._id || i)}
          renderItem={renderItem}
          contentContainerStyle={{ padding: 16 }}
          ListEmptyComponent={
            <Text testID="search-results-empty" style={{ textAlign: 'center', color: theme.colors.textDim, marginTop: 40 }}>
              No {category} records found for "{term}"
            </Text>
          }
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingBottom: 12, paddingHorizontal: 16, borderBottomWidth: 1 },
  h1: { fontSize: 18, fontWeight: '800' },
  note: { flexDirection: 'row', alignItems: 'center', padding: 10, marginHorizontal: 16, marginTop: 10, borderRadius: 10 },
  card: { borderWidth: 1, borderRadius: 14, padding: 14, marginBottom: 10 },
  cardTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 },
  badge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999 },
  title: { fontSize: 16, fontWeight: '800', marginBottom: 4 },
  meta: { fontSize: 13, marginTop: 2 },
});
