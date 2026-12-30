import React, { useState } from 'react';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
  Linking,
  StyleSheet,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../context/ThemeContext';
import { useToast } from '../../context/ToastContext';
import Badge from '../../components/Badge';
import Button from '../../components/Button';
import { colors } from '../../theme/colors';
import {
  CATEGORY_OPTIONS,
  categoryBalance,
  categoryLabel,
  computeUnpaid,
  formatKhataDate,
  formatRupees,
  formatSignedRupees,
  getBalanceMeta,
  isBillEntry,
} from './khataHelpers';

export default function KhataCustomerDetail({
  customer,
  category,
  onChangeCategory,
  activeTab,
  onChangeTab,
  onBack,
  onEditCustomer,
  onDeleteCustomer,
  onNewEntry,
  onEditEntry,
  onDeleteEntry,
  onOpenBill,
  entries,
  entriesLoading,
  entriesLoadingMore,
  entriesError,
  entriesHasMore,
  onRefresh,
  refreshing,
  onLoadMoreEntries,
  onRetryEntries,
  sales,
  salesLoading,
  salesLoadingMore,
  salesError,
  salesHasMore,
  onLoadMoreSales,
  onRetrySales,
}) {
  const { theme } = useTheme();
  const { showToast } = useToast();
  const [expandedSales, setExpandedSales] = useState({});

  const balanceMeta = getBalanceMeta(categoryBalance(customer, category), theme);
  // Show both balances when the customer has both types.
  const hasBothTypes =
    (Number(customer.supplementBalance || 0) !== 0 && Number(customer.memberBalance || 0) !== 0) ||
    new Set((entries || []).map((e) => e.category).filter(Boolean)).size > 1;

  const handleCall = () => {
    if (!customer.phone) return;
    Linking.openURL(`tel:${customer.phone}`).catch(() => {
      showToast('Cannot make a phone call on this device', 'error');
    });
  };

  const toggleSale = (saleId) => {
    setExpandedSales((prev) => ({ ...prev, [saleId]: !prev[saleId] }));
  };

  const isEntriesTab = activeTab === 'entries';
  const activeData = isEntriesTab ? entries : sales;
  const activeLoading = isEntriesTab ? entriesLoading : salesLoading;
  const activeLoadingMore = isEntriesTab ? entriesLoadingMore : salesLoadingMore;
  const activeError = isEntriesTab ? entriesError : salesError;
  const activeHasMore = isEntriesTab ? entriesHasMore : salesHasMore;

  const renderHeader = () => (
    <View style={styles.headerBlock}>
      {/* Customer Info + Balance Card */}
      <View
        testID="khata-detail-view"
        style={[
          styles.card,
          { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
        ]}
      >
        <View style={styles.topRow}>
          <TouchableOpacity
            testID="khata-back-btn"
            onPress={onBack}
            accessibilityLabel="Back to customers"
            accessibilityRole="button"
            style={[
              styles.iconBtn,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Ionicons name="arrow-back" size={20} color={theme.colors.text} />
          </TouchableOpacity>

          <View style={styles.nameBlock}>
            <Text
              testID="khata-detail-name"
              style={[styles.customerName, { color: theme.colors.text }]}
              numberOfLines={2}
            >
              {customer.name}
            </Text>
            <Text
              testID="khata-detail-phone"
              style={[styles.customerPhone, { color: theme.colors.textMuted }]}
            >
              {customer.phone || 'No phone'}
            </Text>
            {customer.notes ? (
              <Text
                testID="khata-detail-notes"
                style={[styles.customerNotes, { color: theme.colors.textDim }]}
              >
                {customer.notes}
              </Text>
            ) : null}
          </View>

          <View style={styles.headerActions}>
            {customer.phone ? (
              <TouchableOpacity
                testID="khata-call-btn"
                onPress={handleCall}
                accessibilityLabel="Call customer"
                accessibilityRole="button"
                style={[
                  styles.iconBtn,
                  { backgroundColor: colors.infoBg, borderColor: 'rgba(59, 130, 246, 0.3)' },
                ]}
              >
                <Ionicons name="call-outline" size={18} color={colors.info} />
              </TouchableOpacity>
            ) : null}

            <TouchableOpacity
              testID="khata-edit-customer-btn"
              onPress={() => onEditCustomer(customer)}
              accessibilityLabel="Edit customer"
              accessibilityRole="button"
              style={[
                styles.iconBtn,
                {
                  backgroundColor: theme.colors.surfaceElevated,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Ionicons name="create-outline" size={18} color={theme.colors.text} />
            </TouchableOpacity>

            <TouchableOpacity
              testID="khata-delete-customer-btn"
              onPress={() => onDeleteCustomer(customer)}
              accessibilityLabel="Delete customer"
              accessibilityRole="button"
              style={[
                styles.iconBtn,
                { backgroundColor: colors.dangerBg, borderColor: 'rgba(239, 68, 68, 0.3)' },
              ]}
            >
              <Ionicons name="trash-outline" size={18} color={colors.danger} />
            </TouchableOpacity>
          </View>
        </View>

        <View style={[styles.balanceSection, { borderTopColor: theme.colors.border }]}>
          <View>
            <Text
              testID="khata-detail-balance-label"
              style={[styles.balanceLabel, { color: theme.colors.textMuted }]}
            >
              Balance ({balanceMeta.label})
            </Text>
            <Text
              testID="khata-detail-balance"
              style={[styles.balanceValue, { color: balanceMeta.color }]}
            >
              {balanceMeta.amountText}
            </Text>
            {hasBothTypes ? (
              <Text
                testID="khata-detail-category-balances"
                style={[styles.customerNotes, { color: theme.colors.textMuted }]}
              >
                Supplement: {formatSignedRupees(customer.supplementBalance)} • Member:{' '}
                {formatSignedRupees(customer.memberBalance)}
              </Text>
            ) : null}
          </View>
        </View>

        <View style={styles.entryBtnsRow}>
          <TouchableOpacity
            testID="khata-gave-btn"
            activeOpacity={0.8}
            onPress={() => onNewEntry('GAVE')}
            accessibilityRole="button"
            accessibilityLabel="You gave"
            style={[styles.entryActionBtn, { backgroundColor: colors.danger }]}
          >
            <Ionicons name="arrow-up-circle-outline" size={18} color="#fff" />
            <Text style={styles.entryActionText}>You gave</Text>
          </TouchableOpacity>

          <TouchableOpacity
            testID="khata-got-btn"
            activeOpacity={0.8}
            onPress={() => onNewEntry('GOT')}
            accessibilityRole="button"
            accessibilityLabel="You got"
            style={[styles.entryActionBtn, { backgroundColor: colors.success }]}
          >
            <Ionicons name="arrow-down-circle-outline" size={18} color="#fff" />
            <Text style={styles.entryActionText}>You got</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Tabs */}
      <View style={[styles.tabsRow, { borderBottomColor: theme.colors.border }]}>
        <TouchableOpacity
          testID="khata-tab-entries"
          activeOpacity={0.75}
          onPress={() => onChangeTab('entries')}
          style={[
            styles.tabBtn,
            isEntriesTab && { borderBottomColor: colors.primary },
          ]}
        >
          <Text
            style={[
              styles.tabText,
              { color: isEntriesTab ? colors.primary : theme.colors.textMuted },
            ]}
          >
            Entries
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          testID="khata-tab-sales"
          activeOpacity={0.75}
          onPress={() => onChangeTab('sales')}
          style={[
            styles.tabBtn,
            !isEntriesTab && { borderBottomColor: colors.primary },
          ]}
        >
          <Text
            style={[
              styles.tabText,
              { color: !isEntriesTab ? colors.primary : theme.colors.textMuted },
            ]}
          >
            Old sales
          </Text>
        </TouchableOpacity>
      </View>

      {isEntriesTab ? (
        <View style={styles.categoryRow}>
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
                  styles.categoryPill,
                  {
                    backgroundColor: active ? colors.primary : theme.colors.card,
                    borderColor: active ? colors.primary : theme.colors.border,
                  },
                ]}
              >
                <Text
                  style={[styles.categoryText, { color: active ? '#fff' : theme.colors.textMuted }]}
                >
                  {opt.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      ) : null}
    </View>
  );

  const renderEntryItem = ({ item }) => {
    const isGave = item.entryType === 'GAVE';
    const isOld = item.source === 'OLD_RECORD';
    const isBill = isBillEntry(item);
    const amtColor = isGave ? colors.danger : colors.success;

    return (
      <View
        testID={`khata-entry-row-${item.id}`}
        style={[
          styles.rowCard,
          { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
        ]}
      >
        <View style={styles.entryLeft}>
          <View style={styles.badgesLine}>
            <Badge
              label={isGave ? 'You gave' : 'You got'}
              type={isGave ? 'danger' : 'success'}
              size="sm"
            />
            <Text style={[styles.dateText, { color: theme.colors.textMuted }]}>
              {formatKhataDate(item.entryDate, 'No date')}
            </Text>
            {item.paymentMode ? (
              <Text style={[styles.metaSmall, { color: theme.colors.textDim }]}>
                • {item.paymentMode}
              </Text>
            ) : null}
            {isOld ? (
              <View testID="khata-old-record-badge">
                <Badge label="Old record" type="warning" size="sm" />
              </View>
            ) : null}
            {isBill ? (
              <View testID="khata-bill-badge">
                <Badge label="Bill" type="info" size="sm" />
              </View>
            ) : null}
            {category === 'all' && item.category ? (
              <Text style={[styles.metaSmall, { color: theme.colors.textDim }]}>
                • {categoryLabel(item.category)}
              </Text>
            ) : null}
          </View>

          {isBill ? (
            <Text style={[styles.billTitle, { color: theme.colors.text }]}>
              {[item.billType, item.billLabel].filter(Boolean).join(' • ')}
            </Text>
          ) : null}

          {item.note ? (
            <Text style={[styles.noteText, { color: theme.colors.textMuted }]}>
              {item.note}
            </Text>
          ) : null}

          {isBill ? (
            item.invoiceId ? (
              <TouchableOpacity
                testID={`khata-open-bill-${item.id}`}
                onPress={() => onOpenBill?.(item.invoiceId)}
                accessibilityRole="button"
                accessibilityLabel="Open bill"
                hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                activeOpacity={0.7}
                style={styles.openBillLink}
              >
                <Text style={styles.openBillText}>Open bill</Text>
              </TouchableOpacity>
            ) : (
              <Text style={[styles.noteText, { color: theme.colors.textDim }]}>
                Change this bill in Finance
              </Text>
            )
          ) : null}
        </View>

        <View style={styles.entryRight}>
          <View style={{ alignItems: 'flex-end' }}>
            <Text
              testID={`khata-entry-amount-${item.id}`}
              style={[styles.entryAmt, { color: amtColor }]}
            >
              ₹{formatRupees(item.amount)}
            </Text>
            <Text
              testID={`khata-entry-running-${item.id}`}
              style={[styles.runningText, { color: theme.colors.textDim }]}
            >
              Bal: {formatSignedRupees(item.runningBalance)}
            </Text>
          </View>

          {!isOld && !isBill ? (
            <View style={styles.entryIcons}>
              <TouchableOpacity
                testID={`khata-edit-entry-${item.id}`}
                onPress={() => onEditEntry(item)}
                accessibilityLabel="Edit entry"
                accessibilityRole="button"
                hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                style={styles.smallIconBtn}
              >
                <Ionicons name="create-outline" size={17} color={theme.colors.textMuted} />
              </TouchableOpacity>
              <TouchableOpacity
                testID={`khata-delete-entry-${item.id}`}
                onPress={() => onDeleteEntry(item)}
                accessibilityLabel="Delete entry"
                accessibilityRole="button"
                hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                style={styles.smallIconBtn}
              >
                <Ionicons name="trash-outline" size={17} color={colors.danger} />
              </TouchableOpacity>
            </View>
          ) : null}
        </View>
      </View>
    );
  };

  const renderSaleItem = ({ item }) => {
    const isExpanded = Boolean(expandedSales[item.id]);
    const unpaid = computeUnpaid(item.total, item.received);
    const itemsList = Array.isArray(item.items) ? item.items : [];
    const unconfirmed = item.itemMatchStatus === 'ambiguous';

    return (
      <TouchableOpacity
        testID={`khata-sale-row-${item.id}`}
        activeOpacity={0.8}
        onPress={() => toggleSale(item.id)}
        style={[
          styles.rowCardCol,
          { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
        ]}
      >
        <View style={styles.saleTopRow}>
          <View style={{ flex: 1, marginRight: 8 }}>
            <View style={styles.badgesLine}>
              <Text style={[styles.saleTitle, { color: theme.colors.text }]}>
                {item.billNumber ? `Bill #${item.billNumber}` : 'Sale'}
              </Text>
              <View testID="khata-old-record-badge">
                <Badge label="Old record" type="warning" size="sm" />
              </View>
            </View>
            <Text style={[styles.dateText, { color: theme.colors.textMuted, marginTop: 4 }]}>
              {formatKhataDate(item.saleDate, 'No date')}
              {item.paymentMode ? ` • ${item.paymentMode}` : ''}
            </Text>
          </View>

          <View style={{ alignItems: 'flex-end' }}>
            <Text style={[styles.saleTotal, { color: theme.colors.text }]}>
              Total: ₹{formatRupees(item.total)}
            </Text>
            <Text style={[styles.saleSub, { color: colors.success }]}>
              Received: ₹{formatRupees(item.received)}
            </Text>
            <Text
              style={[
                styles.saleSub,
                { color: unpaid > 0 ? colors.danger : theme.colors.textDim },
              ]}
            >
              Unpaid: ₹{formatRupees(unpaid)}
            </Text>
          </View>
        </View>

        {unconfirmed ? (
          <View testID="khata-items-not-confirmed" style={styles.unconfirmedRow}>
            <Ionicons name="alert-circle-outline" size={14} color={colors.warning} />
            <Text style={styles.unconfirmedText}>Items not confirmed</Text>
          </View>
        ) : null}

        <View style={[styles.saleExpandHint, { borderTopColor: theme.colors.border }]}>
          <Text style={[styles.expandHintText, { color: colors.primary }]}>
            {isExpanded ? 'Hide items' : `Tap to view items (${itemsList.length})`}
          </Text>
          <Ionicons
            name={isExpanded ? 'chevron-up' : 'chevron-down'}
            size={16}
            color={colors.primary}
          />
        </View>

        {isExpanded ? (
          <View
            testID={`khata-sale-items-${item.id}`}
            style={[styles.saleItemsBox, { borderTopColor: theme.colors.border }]}
          >
            {itemsList.length === 0 ? (
              <Text style={[styles.metaSmall, { color: theme.colors.textDim }]}>
                No item details.
              </Text>
            ) : (
              itemsList.map((it) => (
                <View key={it.id} style={styles.saleItemLine}>
                  <Text
                    style={[styles.saleItemName, { color: theme.colors.text }]}
                    numberOfLines={2}
                  >
                    {it.name} × {formatRupees(it.quantity)}
                  </Text>
                  <Text style={[styles.saleItemAmount, { color: theme.colors.text }]}>
                    ₹{formatRupees(it.amount)}
                  </Text>
                </View>
              ))
            )}
          </View>
        ) : null}
      </TouchableOpacity>
    );
  };

  const renderEmptyOrError = () => {
    if (activeLoading) {
      return (
        <View style={styles.centerBox}>
          <ActivityIndicator size="small" color={colors.primary} />
        </View>
      );
    }
    if (activeError) {
      return (
        <View
          testID={isEntriesTab ? 'khata-entries-error' : 'khata-sales-error'}
          style={[
            styles.emptyCard,
            { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
          ]}
        >
          <Ionicons name="alert-circle-outline" size={28} color={colors.danger} />
          <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>{activeError}</Text>
          <Button
            testID={isEntriesTab ? 'khata-entries-retry-btn' : 'khata-sales-retry-btn'}
            title="Retry"
            size="sm"
            onPress={isEntriesTab ? onRetryEntries : onRetrySales}
            style={{ marginTop: 10 }}
          />
        </View>
      );
    }
    return (
      <View
        testID={isEntriesTab ? 'khata-entries-empty' : 'khata-sales-empty'}
        style={[
          styles.emptyCard,
          { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
        ]}
      >
        <Ionicons
          name={isEntriesTab ? 'document-text-outline' : 'receipt-outline'}
          size={30}
          color={theme.colors.textDim}
        />
        <Text style={[styles.emptyTitle, { color: theme.colors.textMuted }]}>
          {isEntriesTab ? 'No entries yet.' : 'No old sales for this customer.'}
        </Text>
      </View>
    );
  };

  return (
    <FlatList
      data={activeError ? [] : activeData}
      keyExtractor={(item) => String(item.id)}
      renderItem={isEntriesTab ? renderEntryItem : renderSaleItem}
      ListHeaderComponent={renderHeader}
      ListEmptyComponent={renderEmptyOrError}
      ListFooterComponent={
        activeLoadingMore ? (
          <View style={styles.footerLoader}>
            <ActivityIndicator size="small" color={colors.primary} />
          </View>
        ) : null
      }
      onEndReached={() => {
        if (activeHasMore && !activeLoading && !activeLoadingMore) {
          if (isEntriesTab) onLoadMoreEntries();
          else onLoadMoreSales();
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
      showsVerticalScrollIndicator={false}
    />
  );
}

const styles = StyleSheet.create({
  listContent: {
    padding: 16,
    paddingBottom: 36,
  },
  headerBlock: {
    marginBottom: 10,
  },
  card: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 16,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  iconBtn: {
    width: 38,
    height: 38,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  nameBlock: {
    flex: 1,
    marginHorizontal: 12,
  },
  customerName: {
    fontSize: 18,
    fontWeight: '700',
  },
  customerPhone: {
    fontSize: 13,
    marginTop: 2,
  },
  customerNotes: {
    fontSize: 12,
    marginTop: 4,
    lineHeight: 17,
  },
  headerActions: {
    flexDirection: 'row',
    gap: 6,
  },
  balanceSection: {
    marginTop: 14,
    paddingTop: 14,
    borderTopWidth: 1,
  },
  balanceLabel: {
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  balanceValue: {
    fontSize: 26,
    fontWeight: '800',
    marginTop: 2,
  },
  entryBtnsRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 14,
  },
  entryActionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: 12,
    gap: 6,
  },
  entryActionText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '700',
  },
  categoryRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 10,
  },
  categoryPill: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 9999,
    borderWidth: 1,
  },
  categoryText: {
    fontSize: 12,
    fontWeight: '600',
  },
  billTitle: {
    fontSize: 13,
    fontWeight: '700',
    marginTop: 6,
  },
  tabsRow: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    marginTop: 14,
  },
  tabBtn: {
    paddingVertical: 11,
    paddingHorizontal: 16,
    borderBottomWidth: 2,
    borderBottomColor: 'transparent',
  },
  tabText: {
    fontSize: 14,
    fontWeight: '700',
  },
  rowCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: 14,
    borderWidth: 1,
    padding: 14,
    marginBottom: 10,
  },
  rowCardCol: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 14,
    marginBottom: 10,
  },
  entryLeft: {
    flex: 1,
    marginRight: 10,
  },
  badgesLine: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  dateText: {
    fontSize: 12,
    fontWeight: '500',
  },
  metaSmall: {
    fontSize: 12,
  },
  noteText: {
    fontSize: 12,
    marginTop: 6,
    lineHeight: 17,
  },
  openBillLink: {
    alignSelf: 'flex-start',
    marginTop: 6,
  },
  openBillText: {
    color: colors.primary,
    fontSize: 12,
    fontWeight: '600',
  },
  entryRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  entryAmt: {
    fontSize: 15,
    fontWeight: '800',
  },
  runningText: {
    fontSize: 11,
    marginTop: 2,
  },
  entryIcons: {
    flexDirection: 'row',
    gap: 4,
  },
  smallIconBtn: {
    padding: 6,
  },
  saleTopRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  saleTitle: {
    fontSize: 14,
    fontWeight: '700',
  },
  saleTotal: {
    fontSize: 14,
    fontWeight: '700',
  },
  saleSub: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: 2,
  },
  unconfirmedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 8,
    backgroundColor: colors.warningBg,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    alignSelf: 'flex-start',
  },
  unconfirmedText: {
    color: colors.warning,
    fontSize: 12,
    fontWeight: '700',
  },
  saleExpandHint: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 10,
    paddingTop: 8,
    borderTopWidth: 1,
  },
  expandHintText: {
    fontSize: 12,
    fontWeight: '600',
  },
  saleItemsBox: {
    marginTop: 8,
    paddingTop: 8,
    borderTopWidth: 1,
    gap: 6,
  },
  saleItemLine: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 10,
  },
  saleItemName: {
    flex: 1,
    fontSize: 12,
  },
  saleItemAmount: {
    fontSize: 12,
    fontWeight: '700',
  },
  centerBox: {
    paddingVertical: 28,
    alignItems: 'center',
  },
  emptyCard: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 24,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
  },
  emptyTitle: {
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 8,
  },
  footerLoader: {
    paddingVertical: 16,
    alignItems: 'center',
  },
});
