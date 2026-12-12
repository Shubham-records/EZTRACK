import React, { useContext, useEffect, useState } from 'react';
import { View, Text, StyleSheet, AppState, TouchableOpacity } from 'react-native';
import { NavigationContext } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../context/ThemeContext';
import { api } from '../services/api';
import { onAccessChanged } from '../services/accessEvents';
import { useAuth } from '../context/AuthContext';

const REFRESH_MS = 5 * 60 * 1000;

// One shared poller for all mounted banners (Header is mounted per screen).
let current = null;
const subscribers = new Set();
let timer = null;
let appStateSub = null;
let unsubEvents = null;
let inFlight = false;

const publish = (next) => {
  current = next;
  subscribers.forEach((cb) => cb(next));
};

const refresh = async () => {
  if (inFlight) return;
  inFlight = true;
  try {
    const res = await api.get('/api/auth/access-state');
    if (res.ok && res.data && typeof res.data === 'object') publish(res.data);
  } catch (_) {
    // ignore: offline or server error
  } finally {
    inFlight = false;
  }
};

const startPolling = () => {
  refresh();
  timer = setInterval(refresh, REFRESH_MS);
  appStateSub = AppState.addEventListener('change', (s) => {
    if (s === 'active') refresh();
  });
  unsubEvents = onAccessChanged(refresh);
};

const stopPolling = () => {
  if (timer) clearInterval(timer);
  timer = null;
  appStateSub?.remove?.();
  appStateSub = null;
  unsubEvents?.();
  unsubEvents = null;
};

const subscribe = (cb) => {
  subscribers.add(cb);
  if (subscribers.size === 1) startPolling();
  else if (current) cb(current);
  return () => {
    subscribers.delete(cb);
    if (subscribers.size === 0) stopPolling();
  };
};

const fmtDate = (v) => {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};

export const buildBanners = (state) => {
  if (!state) return [];
  const out = [];
  const m = state.maintenance || {};
  if (m.noticeVisible) {
    out.push({
      type: 'maintenance',
      tone: 'info',
      icon: 'construct-outline',
      text: m.noticeMessage || 'Scheduled maintenance is planned.',
    });
  }
  if (m.restrictInEffect) {
    out.push({
      type: 'restrict',
      tone: 'warning',
      icon: 'pause-circle-outline',
      text: m.restrictMessage || 'Operations are paused for maintenance.',
    });
  }
  if (state.readOnly && (state.reason === 'trial_ended' || state.reason === 'plan_expired')) {
    const expired = state.reason === 'plan_expired';
    let text = expired
      ? `Your plan expired on ${fmtDate(state.currentPeriodEnd) || 'a previous date'}. Your account is read-only. Renew to continue.`
      : state.message || 'Your free trial has ended';
    if (!expired && !state.message) text = 'Your free trial has ended';
    const purge = fmtDate(state.purgeAfter);
    if (purge) text += ` All data will be permanently deleted on ${purge}.`;
    out.push({ type: 'readonly', tone: 'danger', icon: 'lock-closed-outline', text });
  } else if (state.trialEndsAt && !state.currentPeriodEnd && !state.readOnly) {
    const ends = new Date(state.trialEndsAt).getTime();
    if (!Number.isNaN(ends) && ends > Date.now()) {
      const days = Math.max(1, Math.ceil((ends - Date.now()) / 86400000));
      out.push({
        type: 'trial',
        tone: 'yellow',
        icon: 'time-outline',
        text: `Free trial: ${days} day${days === 1 ? '' : 's'} left`,
      });
    }
  }
  return out;
};

const TONES = {
  info: { fg: '#3b82f6', bg: 'rgba(59, 130, 246, 0.14)', border: 'rgba(59, 130, 246, 0.3)' },
  warning: { fg: '#f59e0b', bg: 'rgba(245, 158, 11, 0.14)', border: 'rgba(245, 158, 11, 0.3)' },
  danger: { fg: '#ef4444', bg: 'rgba(239, 68, 68, 0.14)', border: 'rgba(239, 68, 68, 0.3)' },
  yellow: { fg: '#eab308', bg: 'rgba(234, 179, 8, 0.14)', border: 'rgba(234, 179, 8, 0.3)' },
};

export function BannerList({ banners, onPressBanner }) {
  const { theme } = useTheme();
  if (!banners.length) return null;
  return (
    <View>
      {banners.map((b) => {
        const t = TONES[b.tone];
        const fg = b.tone === 'yellow' && !theme.isDark ? '#a16207' : t.fg;
        const tappable = !!onPressBanner && (b.type === 'readonly' || b.type === 'trial');
        const Wrapper = tappable ? TouchableOpacity : View;
        return (
          <Wrapper
            key={b.type}
            testID={`access-banner-${b.type}`}
            accessibilityRole={tappable ? 'button' : 'alert'}
            {...(tappable ? { onPress: onPressBanner, activeOpacity: 0.7 } : {})}
            style={[styles.banner, { backgroundColor: t.bg, borderBottomColor: t.border }]}
          >
            <Ionicons name={b.icon} size={14} color={fg} style={styles.icon} />
            <Text style={[styles.text, { color: fg }]}>{b.text}</Text>
            {tappable ? (
              <Text testID="access-banner-subscribe" style={[styles.cta, { color: fg }]}>
                {b.type === 'readonly' ? 'Renew' : 'Plans'}
              </Text>
            ) : null}
          </Wrapper>
        );
      })}
    </View>
  );
}

export default function AccessBanner() {
  const [state, setState] = useState(current);
  const { userRole } = useAuth();
  const navigation = useContext(NavigationContext);
  useEffect(() => subscribe(setState), []);
  const onPress =
    userRole === 'OWNER' && navigation ? () => navigation.navigate('Subscription') : undefined;
  return <BannerList banners={buildBanners(state)} onPressBanner={onPress} />;
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: 1,
    paddingVertical: 6,
    paddingHorizontal: 12,
  },
  icon: { marginRight: 6 },
  text: { flex: 1, fontSize: 11, fontWeight: '600' },
  cta: { fontSize: 11, fontWeight: '800', textDecorationLine: 'underline', marginLeft: 8 },
});
