import React from 'react';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
  StyleSheet,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../context/ThemeContext';
import Input from '../../components/Input';
import Button from '../../components/Button';
import { colors } from '../../theme/colors';
import {
  CATEGORY_OPTIONS,
  FILTER_OPTIONS,
  formatKhataDate,
  formatRupees,
  getBalanceMeta,
} from './khataHelpers';

export default function KhataCustomerList({
  customers,
  totals,
  totalCount,
  loading,
  refreshing,
  loadingMore,
  hasMore,
  listError,
  showingCache,
  hasLoadedList,
  searchInput,
  filter,
  category,
  onChangeCategory,
  isOwner,
  isOnline,
  onChangeSearch,
  onChangeFilter,
  onAddCustomer,
  onSelectCustomer,
  onRefresh,
  onLoadMore,
  onRetry,
}) {
  const { theme } = useTheme();
  const showSummary = Boolean(hasLoadedList || showingCache);

  const renderCustomerRow = ({ item }) => {
    const meta = getBalanceMeta(item.balance, theme);
    return (
      <TouchableOpacity
        testID={`khata-customer-row-${item.id}`}
        activeOpacity={0.8}
        onPress={() => onSelectCustomer(item)}
        style={[
          styles.customerRow,
          { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
        ]}
      >
        <View style={styles.customerInfo}>
          <Text style={[styles.rowName, { color: theme.colors.text }]} numberOfLines={1}>
            {item.name}
          </Text>
          <View style={styles.rowMeta}>
            {item.phone ? (
              <Text style={[styles.rowSub, { color: theme.colors.textMuted }]}>
                {item.phone}
              </Text>
            ) : (
              <Text style={[styles.rowSub, { color: theme.colors.textDim }]}>No phone</Text>
            )}
            <Text style={[styles.rowDot, { color: theme.colors.textDim }]}>•</Text>
            <Text style={[styles.rowSub, { color: theme.colors.textDim }]}>
              {item.lastEntryDate
                ? `Last: ${formatKhataDate(item.lastEntryDate)}`
                : 'No entries'}
            </Text>
          </View>
        </View>

        <View style={styles.rowBalance}>
          <Text style={[styles.rowAmount, { color: meta.color }]}>{meta.amountText}</Text>
          <Text style={[styles.rowBalanceLabel, { color: meta.color }]}>{meta.label}</Text>
        </View>
      </TouchableOpacity>
    );
  };

  const renderListHeader = () => (
    <View style={styles.listHeader}>
      <View style={styles.titleRow}>
        <View style={{ flex: 1 }}>
          <Text style={[styles.pageTitle, { color: theme.colors.text }]}>Khata</Text>
          <Text style={[styles.pageSubtitle, { color: theme.colors.textDim }]}>
            Track customer credit and payments
          </Text>
        </View>
        <Button
          testID="khata-add-customer-btn"
          title="Add customer"
          size="sm"
          icon={<Ionicons name="add" size={16} color="#fff" />}
          onPress={onAddCustomer}
        />
      </View>

      <View style={styles.totalsRow}>
        <View
          testID="khata-total-get-card"
          style={[
            styles.totalCard,
            { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
          ]}
        >
          <Text style={[styles.totalLabel, { color: theme.colors.textMuted }]}>
            You will get
          </Text>
          <Text
            testID="khata-total-get"
            style={[styles.totalAmount, { color: colors.success }]}
            numberOfLines={1}
            adjustsFontSizeToFit
          >
            {showSummary ? `₹${formatRupees(totals.youWillGet)}` : '—'}
          </Text>
        </View>

        <View
          testID="khata-total-give-card"
          style={[
            styles.totalCard,
            { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
          ]}
        >
          <Text style={[styles.totalLabel, { color: theme.colors.textMuted }]}>
            You will give
          </Text>
          <Text
            testID="khata-total-give"
            style={[styles.totalAmount, { color: colors.danger }]}
            numberOfLines={1}
            adjustsFontSizeToFit
          >
            {showSummary ? `₹${formatRupees(totals.youWillGive)}` : '—'}
          </Text>
        </View>
      </View>

      <View style={styles.filtersRow}>
        {CATEGORY_OPTIONS.map((opt) => {
          const active = category === opt.key;
          return (
            <TouchableOpacity
              key={opt.key}
              testID={`khata-category-${opt.key}`}
              activeOpacity={0.75}
              onPress={() => onChangeCategory(opt.key)}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              style={[
                styles.filterPill,
                {
                  backgroundColor: active ? colors.primary : theme.colors.card,
                  borderColor: active ? colors.primary : theme.colors.border,
                },
              ]}
            >
              <Text
                style={[styles.filterText, { color: active ? '#fff' : theme.colors.textMuted }]}
              >
                {opt.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <Input
        testID="khata-search-input"
        placeholder="Search by name or phone..."
        value={searchInput}
        onChangeText={onChangeSearch}
        leftIcon={<Ionicons name="search" size={18} color={theme.colors.textDim} />}
        rightIcon={
          searchInput ? (
            <TouchableOpacity
              testID="khata-search-clear-btn"
              onPress={() => onChangeSearch('')}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <Ionicons name="close-circle" size={18} color={theme.colors.textDim} />
            </TouchableOpacity>
          ) : null
        }
        containerStyle={{ marginBottom: 10 }}
      />

      <View style={styles.filtersRow}>
        {FILTER_OPTIONS.map((opt) => {
          const active = filter === opt.key;
          return (
            <TouchableOpacity
              key={opt.key}
              testID={`khata-filter-${opt.key}`}
              activeOpacity={0.75}
              onPress={() => onChangeFilter(opt.key)}
              style={[
                styles.filterPill,
                {
                  backgroundColor: active ? colors.primary : theme.colors.card,
                  borderColor: active ? colors.primary : theme.colors.border,
                },
              ]}
            >
              <Text
                style={[
                  styles.filterText,
                  { color: active ? '#fff' : theme.colors.textMuted },
                ]}
              >
                {opt.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <View style={styles.countRow}>
        {showingCache ? (
          <Text testID="khata-offline-note" style={[styles.cacheNote, { color: colors.warning }]}>
            Offline — showing saved list
          </Text>
        ) : (
          <View />
        )}
        {showSummary ? (
          <Text style={[styles.countText, { color: theme.colors.textDim }]}>
            {totalCount} customer{totalCount === 1 ? '' : 's'}
          </Text>
        ) : null}
      </View>
    </View>
  );

  const renderListEmpty = () => {
    if (loading) {
      return (
        <View testID="khata-loading" style={styles.centerBox}>
          <ActivityIndicator size="large" color={colors.primary} />
        </View>
      );
    }
    if (listError) {
      return (
        <View
          testID="khata-error-box"
          style={[
            styles.stateCard,
            { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
          ]}
        >
          <Ionicons name="alert-circle-outline" size={32} color={colors.danger} />
          <Text style={[styles.stateTitle, { color: theme.colors.text }]}>{listError}</Text>
          <Button
            testID="khata-retry-btn"
            title="Retry"
            size="sm"
            onPress={onRetry}
            style={{ marginTop: 12 }}
          />
        </View>
      );
    }
    return (
      <View
        testID="khata-empty-list"
        style={[
          styles.stateCard,
          { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
        ]}
      >
        <Ionicons name="book-outline" size={36} color={theme.colors.textDim} />
        <Text style={[styles.stateTitle, { color: theme.colors.text }]}>
          No customers found
        </Text>
        <Text style={[styles.stateSubtitle, { color: theme.colors.textMuted }]}>
          Add a customer to start tracking credit entries.
        </Text>
        {isOwner ? (
          <Text
            testID="khata-migration-note"
            style={[styles.migrationNote, { color: theme.colors.textDim }]}
          >
            To import old records, open Migration on the EZTRACK website.
          </Text>
        ) : null}
      </View>
    );
  };

  return (
    <FlatList
      data={loading || listError ? [] : customers}
      keyExtractor={(item) => String(item.id)}
      renderItem={renderCustomerRow}
      ListHeaderComponent={renderListHeader}
      ListEmptyComponent={renderListEmpty}
      ListFooterComponent={
        loadingMore ? (
          <View style={styles.footerLoader}>
            <ActivityIndicator size="small" color={colors.primary} />
          </View>
        ) : null
      }
      onEndReached={() => {
        if (hasMore && !loading && !loadingMore && isOnline) {
          onLoadMore();
        }
      }}
      onEndReachedThreshold={0.4}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          tintColor={colors.primary}
          colors={[colors.primary]}
        />
      }
      contentContainerStyle={styles.listContent}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      showsVerticalScrollIndicator={false}
    />
  );
}

const styles = StyleSheet.create({
  listContent: {
    padding: 16,
    paddingBottom: 36,
  },
  listHeader: {
    marginBottom: 8,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    marginBottom: 14,
  },
  pageTitle: {
    fontSize: 22,
    fontWeight: '800',
  },
  pageSubtitle: {
    fontSize: 13,
    marginTop: 2,
  },
  totalsRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 14,
  },
  totalCard: {
    flex: 1,
    borderRadius: 14,
    borderWidth: 1,
    padding: 14,
  },
  totalLabel: {
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  totalAmount: {
    fontSize: 20,
    fontWeight: '800',
    marginTop: 4,
  },
  filtersRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 8,
  },
  filterPill: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 9999,
    borderWidth: 1,
  },
  filterText: {
    fontSize: 12,
    fontWeight: '600',
  },
  countRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  cacheNote: {
    fontSize: 12,
    fontWeight: '600',
  },
  countText: {
    fontSize: 12,
  },
  customerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: 14,
    borderWidth: 1,
    padding: 14,
    marginBottom: 10,
  },
  customerInfo: {
    flex: 1,
    marginRight: 12,
  },
  rowName: {
    fontSize: 15,
    fontWeight: '700',
  },
  rowMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    marginTop: 3,
    gap: 6,
  },
  rowSub: {
    fontSize: 12,
  },
  rowDot: {
    fontSize: 12,
  },
  rowBalance: {
    alignItems: 'flex-end',
  },
  rowAmount: {
    fontSize: 15,
    fontWeight: '800',
  },
  rowBalanceLabel: {
    fontSize: 11,
    fontWeight: '600',
    marginTop: 2,
  },
  centerBox: {
    paddingVertical: 40,
    alignItems: 'center',
  },
  stateCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 28,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 8,
  },
  stateTitle: {
    fontSize: 15,
    fontWeight: '700',
    textAlign: 'center',
    marginTop: 10,
  },
  stateSubtitle: {
    fontSize: 13,
    textAlign: 'center',
    marginTop: 4,
  },
  migrationNote: {
    fontSize: 12,
    textAlign: 'center',
    marginTop: 12,
    lineHeight: 18,
  },
  footerLoader: {
    paddingVertical: 16,
    alignItems: 'center',
  },
});
