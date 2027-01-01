import React, { useEffect } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Switch, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../context/ThemeContext';
import { useSync } from '../../context/SyncContext';
import {
  isDeviceOnline,
  isBackendReachable,
  probeBackendReachability,
} from '../../services/api';
import { BILLING_CACHE_KEYS, saveBillingCache } from '../../services/billingCache';
import { colors } from '../../theme/colors';
import Button from '../../components/Button';

export const PERIODS = ['Daily', 'Monthly', 'Quaterly', 'HalfYearly', 'Yearly'];
export const BILLING_TYPES = ['Admission', 'Re-Admission', 'Renewal', 'Protein'];

// The backend owns the setting defaults. Do not add defaults here.
export const toFieldText = (value) => (value === null || value === undefined ? '' : String(value));

// A missing boolean stays undefined, so that Save does not send it.
export const toFieldBool = (value) =>
  value === null || value === undefined ? undefined : Boolean(value);

// A blank text that the user did not change is not sent. It can be a value that did not load.
export const textOrOmit = (value, initialValue) =>
  value === '' && initialValue === '' ? undefined : value;

// A blank text is not sent. The saved value stays.
export const keptTextOrOmit = (value) => (String(value ?? '').trim() === '' ? undefined : value);

// Each field is [value now, value at load]. Tell the user when a field that they emptied was not saved.
export const savedMessage = (successText, fields) =>
  fields.some(([now, before]) => String(now ?? '').trim() === '' && String(before ?? '') !== '')
    ? `${successText}. Some empty fields kept their saved value.`
    : successText;

// Rules are [key, label, text, type]. The types are 'min1', 'zero' and 'percent'.
// An empty field has no error. It keeps the saved value.
export const numberErrors = (rules) => {
  const errors = {};
  rules.forEach(([key, label, text, type]) => {
    const trimmed = String(text ?? '').trim();
    if (trimmed === '') return;
    const n = Number(trimmed);
    if (type === 'min1') {
      if (!(Number.isInteger(n) && n >= 1)) errors[key] = `${label} must be 1 or more.`;
    } else if (type === 'percent') {
      if (!(n >= 0 && n <= 100)) errors[key] = `${label} must be 0 to 100.`;
    } else if (!(Number.isFinite(n) && n >= 0)) {
      errors[key] = `${label} must be 0 or more.`;
    }
  });
  return errors;
};

// An empty or invalid number gives undefined. JSON drops the key, so the backend keeps its value.
export const intOrOmit = (text) => {
  const n = parseInt(text, 10);
  return Number.isNaN(n) ? undefined : n;
};

export const floatOrOmit = (text) => {
  const n = parseFloat(text);
  return Number.isNaN(n) ? undefined : n;
};

export async function ensureOnlineOrToast(showToast, message) {
  const online = await isDeviceOnline();
  const reachable = online
    ? (isBackendReachable() ? true : await probeBackendReachability())
    : false;
  if (!online || !reachable) {
    showToast?.(
      message ||
        (!online
          ? 'You are offline. Settings changes are online-only and cannot be queued.'
          : 'Server unreachable. Settings changes are online-only and cannot be queued.'),
      'error'
    );
    return false;
  }
  return true;
}

export async function syncSettingsCache(settingsData, gymId) {
  if (!settingsData || typeof settingsData !== 'object') return false;
  return await saveBillingCache(BILLING_CACHE_KEYS.GYM_SETTINGS, settingsData, gymId);
}

export async function syncMemberMatrixCache(matrix, gymId) {
  if (!matrix || typeof matrix !== 'object') return false;
  return await saveBillingCache(BILLING_CACHE_KEYS.MEMBER_MATRIX, matrix, gymId);
}

export async function syncPtMatrixCache(matrix, gymId) {
  if (!matrix || typeof matrix !== 'object') return false;
  return await saveBillingCache(BILLING_CACHE_KEYS.PT_MATRIX, matrix, gymId);
}

export async function syncTermsCache(allTerms, gymId) {
  if (!Array.isArray(allTerms)) return false;
  await Promise.all(
    BILLING_TYPES.map((target) => {
      const matching = allTerms.filter(
        (t) =>
          t &&
          t.isActive !== false &&
          Array.isArray(t.appliesTo) &&
          t.appliesTo.includes(target)
      );
      return saveBillingCache(`${BILLING_CACHE_KEYS.TERMS_PREFIX}${target}`, matching, gymId);
    })
  );
  return true;
}

export async function syncBranchDetailsCache(branchData, gymId) {
  if (!branchData || typeof branchData !== 'object') return false;
  return await saveBillingCache(BILLING_CACHE_KEYS.BRANCH_DETAILS, branchData, gymId);
}

export function OfflineOnlineOnlyNotice({ message, testID = 'settings-offline-banner' }) {
  const { isOnline, isBackendUnreachable, probeReachability } = useSync();

  useEffect(() => {
    if (isOnline && probeReachability) {
      probeReachability();
    }
  }, [isOnline, probeReachability]);

  if (isOnline && !isBackendUnreachable) return null;

  const defaultText = !isOnline
    ? 'You are offline. Settings changes are online-only and will not be queued.'
    : 'Server unreachable. Settings changes are online-only and will not be queued.';

  return (
    <View
      testID={testID}
      style={[
        styles.offlineBanner,
        {
          backgroundColor: colors.warningBg,
          borderColor: 'rgba(245, 158, 11, 0.35)',
        },
      ]}
    >
      <Ionicons name="cloud-offline-outline" size={18} color={colors.warning} style={{ marginRight: 10 }} />
      <Text style={[styles.offlineText, { color: colors.warning }]}>
        {message || defaultText}
      </Text>
    </View>
  );
}

export function SettingsLoadError({ onRetry, retrying = false }) {
  const { theme } = useTheme();

  return (
    <View testID="settings-load-error" style={styles.loadError}>
      <Ionicons name="alert-circle-outline" size={36} color={colors.warning} />
      <Text style={[styles.loadErrorText, { color: theme.colors.text }]}>
        Settings did not load. Check your connection.
      </Text>
      <Button testID="settings-load-retry" title="Try again" loading={retrying} onPress={onRetry} />
    </View>
  );
}

export function SettingsSubHeader({
  title,
  subtitle,
  onBack,
  rightAction,
  testIDPrefix = 'settings-sub',
}) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();

  return (
    <View
      style={[
        styles.topBar,
        {
          paddingTop: Math.max(insets.top, Platform.OS === 'android' ? 12 : 0) + 8,
          backgroundColor: theme.colors.surface,
          borderBottomColor: theme.colors.border,
        },
      ]}
    >
      <TouchableOpacity
        testID={`${testIDPrefix}-back-btn`}
        onPress={onBack}
        hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
        style={styles.backBtn}
        accessibilityRole="button"
        accessibilityLabel="Go back"
      >
        <Ionicons name="arrow-back" size={24} color={theme.colors.text} />
      </TouchableOpacity>
      <View style={{ flex: 1 }}>
        <Text style={[styles.topTitle, { color: theme.colors.text }]} numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={[styles.topSub, { color: theme.colors.textDim }]} numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {rightAction ? <View style={{ marginLeft: 8 }}>{rightAction}</View> : null}
    </View>
  );
}

export function SettingSwitchRow({
  label,
  description,
  value,
  onValueChange,
  testID,
  disabled = false,
}) {
  const { theme } = useTheme();

  return (
    <View
      style={[
        styles.switchCard,
        {
          backgroundColor: theme.colors.surfaceElevated,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={{ flex: 1, marginRight: 12 }}>
        <Text style={[styles.switchLabel, { color: theme.colors.text }]}>{label}</Text>
        {description ? (
          <Text style={[styles.switchDesc, { color: theme.colors.textDim }]}>{description}</Text>
        ) : null}
      </View>
      <Switch
        testID={testID}
        value={Boolean(value)}
        onValueChange={onValueChange}
        disabled={disabled || value === undefined || value === null}
        thumbColor={value ? colors.primary : '#f4f3f4'}
        trackColor={{ false: '#767577', true: `${colors.primary}50` }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  loadError: {
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 12,
  },
  loadErrorText: {
    fontSize: 14,
    textAlign: 'center',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: 1,
  },
  backBtn: {
    marginRight: 12,
    padding: 4,
  },
  topTitle: {
    fontSize: 17,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  topSub: {
    fontSize: 12,
    marginTop: 1,
  },
  offlineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: 1,
    marginBottom: 14,
  },
  offlineText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
  },
  switchCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 14,
    borderRadius: 12,
    borderWidth: 1,
    marginBottom: 16,
  },
  switchLabel: {
    fontSize: 14,
    fontWeight: '600',
  },
  switchDesc: {
    fontSize: 12,
    marginTop: 2,
    lineHeight: 16,
  },
});
