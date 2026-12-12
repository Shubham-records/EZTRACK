import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, ActivityIndicator } from 'react-native';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { api } from '../../services/api';
import { emitAccessChanged } from '../../services/accessEvents';
import Input from '../../components/Input';
import Button from '../../components/Button';
import AccessDenied from '../../components/AccessDenied';
import { colors } from '../../theme/colors';
import { SettingsSubHeader } from './settingsShared';

const rupees = (paise) => {
  const r = Number(paise || 0) / 100;
  return `₹${r.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
};

const fmtDate = (iso) => {
  if (!iso) return '-';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? '-'
    : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};

const errText = (res, fallback) => {
  const d = res?.data?.detail;
  if (typeof d === 'string') return d;
  return res?.error || fallback;
};

export default function SubscriptionScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole } = useAuth();
  const { showToast } = useToast();

  const [info, setInfo] = useState(null);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState('');
  const [code, setCode] = useState('');
  const [quote, setQuote] = useState(null);
  const [couponError, setCouponError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await api.get('/api/subscription', { skipOfflineQueue: true });
    if (res.ok && res.data) {
      setInfo(res.data);
      setSelectedId((prev) => prev || res.data.planTier?.id || res.data.plans?.[0]?.id || '');
    } else {
      showToast(errText(res, 'Failed to load subscription'), 'error');
    }
    setLoading(false);
  }, [showToast]);

  useEffect(() => {
    if (userRole === 'OWNER') load();
    else setLoading(false);
  }, [userRole, load]);

  const resetQuote = () => {
    setQuote(null);
    setCouponError('');
  };

  const apply = async () => {
    if (!selectedId || !code.trim()) return;
    setBusy(true);
    setCouponError('');
    const res = await api.post('/api/subscription/quote', {
      planTierId: selectedId,
      couponCode: code.trim(),
    });
    setBusy(false);
    if (res.ok) {
      setQuote(res.data);
      showToast('Coupon applied', 'success');
    } else {
      const msg = errText(res, 'Could not apply coupon');
      setQuote(null);
      setCouponError(msg);
      showToast(msg, 'error');
    }
  };

  const activate = async () => {
    if (!selectedId) return;
    setBusy(true);
    const res = await api.post('/api/subscription/checkout', {
      planTierId: selectedId,
      couponCode: code.trim() || undefined,
    });
    setBusy(false);
    if (res.ok) {
      showToast('Plan activated', 'success');
      setCode('');
      resetQuote();
      await load();
      emitAccessChanged();
    } else {
      const msg =
        res.status === 402
          ? res.data?.detail || 'Online payment is coming soon. Use a coupon or contact support.'
          : errText(res, 'Could not activate plan');
      setCouponError(msg);
      showToast(msg, 'error');
    }
  };

  const header = (
    <SettingsSubHeader
      title="Subscription"
      subtitle="Plan, renewal & coupons"
      onBack={() => navigation.goBack()}
      testIDPrefix="subscription"
    />
  );

  if (userRole !== 'OWNER') {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        {header}
        <AccessDenied detail="Subscription is only available to the gym owner." />
      </View>
    );
  }

  const selectedPlan = info?.plans?.find((p) => p.id === selectedId);
  const payable = quote ? quote.finalAmount : selectedPlan?.priceMonthlyPaise;

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      {header}
      {loading || !info ? (
        <ActivityIndicator style={{ marginTop: 40 }} color={colors.primary} />
      ) : (
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
            <Text style={[styles.label, { color: theme.colors.textDim }]}>Current plan</Text>
            <Text testID="subscription-current-plan" style={[styles.value, { color: theme.colors.text }]}>
              {info.planTier?.name || info.plan || 'None'}
            </Text>
            <Text style={[styles.label, { color: theme.colors.textDim }]}>Status</Text>
            <Text testID="subscription-status" style={[styles.value, { color: theme.colors.text }]}>
              {info.readOnly ? `${info.status} (read-only)` : info.status}
            </Text>
            <Text style={[styles.label, { color: theme.colors.textDim }]}>
              {info.status === 'trial' ? 'Trial ends' : 'Plan ends'}
            </Text>
            <Text testID="subscription-period-end" style={[styles.value, { color: theme.colors.text }]}>
              {fmtDate(info.status === 'trial' ? info.trialEndsAt : info.currentPeriodEnd)}
            </Text>
          </View>

          {info.plans.map((p) => {
            const selected = p.id === selectedId;
            return (
              <TouchableOpacity
                key={p.id}
                testID={`plan-card-${p.code}`}
                activeOpacity={0.8}
                onPress={() => {
                  setSelectedId(p.id);
                  resetQuote();
                }}
                style={[
                  styles.card,
                  {
                    backgroundColor: theme.colors.card,
                    borderColor: selected ? colors.primary : theme.colors.cardBorder,
                    borderWidth: selected ? 2 : 1,
                  },
                ]}
              >
                <Text style={[styles.planName, { color: theme.colors.text }]}>
                  {p.name}
                  {info.planTier?.id === p.id ? '  (current)' : ''}
                </Text>
                <Text style={[styles.price, { color: theme.colors.text }]}>
                  {rupees(p.priceMonthlyPaise)} <Text style={{ fontSize: 12 }}>/ month</Text>
                </Text>
                <Text style={[styles.meta, { color: theme.colors.textDim }]}>
                  Members {p.maxMembers || 'unlimited'} | Staff {p.maxStaff || 'unlimited'} | Branches{' '}
                  {p.maxBranches || 'unlimited'}
                </Text>
              </TouchableOpacity>
            );
          })}

          <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
            <Input
              testID="coupon-input"
              label="Coupon code"
              value={code}
              onChangeText={(v) => {
                setCode(v.toUpperCase());
                resetQuote();
              }}
              placeholder="Enter coupon code"
              autoCapitalize="characters"
            />
            <Button
              testID="coupon-apply"
              title="Apply"
              variant="outline"
              onPress={apply}
              disabled={busy || !code.trim() || !selectedId}
            />
            {couponError ? (
              <Text testID="coupon-error" style={styles.error}>
                {couponError}
              </Text>
            ) : null}
            {quote ? (
              <View testID="coupon-quote" style={{ marginTop: 10 }}>
                <Text style={{ color: theme.colors.text }}>
                  Price ({quote.months} mo): {rupees(quote.amount)}
                </Text>
                <Text style={{ color: colors.primary }}>Discount: -{rupees(quote.discount)}</Text>
                <Text testID="quote-final" style={{ color: theme.colors.text, fontWeight: '700' }}>
                  Total: {rupees(quote.finalAmount)}
                </Text>
              </View>
            ) : null}
            <Text style={[styles.meta, { color: theme.colors.textDim, marginTop: 12 }]}>
              Payable: {rupees(payable)}
            </Text>
            <Button
              testID="subscription-activate"
              title="Activate"
              onPress={activate}
              loading={busy}
              disabled={busy || !selectedId}
              style={{ marginTop: 8 }}
            />
          </View>
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { padding: 16, paddingBottom: 40 },
  card: { borderRadius: 14, borderWidth: 1, padding: 16, marginBottom: 14 },
  label: { fontSize: 11, fontWeight: '700', textTransform: 'uppercase', marginTop: 6 },
  value: { fontSize: 16, fontWeight: '700' },
  planName: { fontSize: 16, fontWeight: '700' },
  price: { fontSize: 22, fontWeight: '800', marginTop: 2 },
  meta: { fontSize: 12, marginTop: 4 },
  error: { color: '#ef4444', marginTop: 8, fontSize: 13 },
});
