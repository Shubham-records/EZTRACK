import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Image, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation } from '@react-navigation/native';
import { useTheme } from '../context/ThemeContext';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import OfflineBanner from './OfflineBanner';
import { colors } from '../theme/colors';

export default function Header({
  title,
  onOpenDrawer,
  rightAction,
}) {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { theme } = useTheme();
  const { gymInfo, gymLogoUrl, currentUser } = useAuth();
  const { waitingCount, failedCount, isSyncing } = useSync();

  const openSyncStatus = () => {
    try {
      navigation?.navigate?.('SyncStatus');
    } catch (_) {}
  };

  return (
    <View style={styles.wrapper}>
      <View
        style={[
          styles.header,
          {
            paddingTop: Math.max(insets.top, Platform.OS === 'android' ? 12 : 0) + 8,
            backgroundColor: theme.colors.surface,
            borderBottomColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.leftContainer}>
          {onOpenDrawer && (
            <TouchableOpacity
              testID="header-menu-btn"
              onPress={onOpenDrawer}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              style={styles.menuButton}
              accessibilityLabel="Open Navigation Menu"
              accessibilityRole="button"
            >
              <Ionicons name="menu" size={26} color={theme.colors.text} />
            </TouchableOpacity>
          )}

          {gymLogoUrl ? (
            <Image
              source={{ uri: gymLogoUrl }}
              style={styles.logo}
              resizeMode="contain"
            />
          ) : (
            <View style={styles.titleWrapper}>
              <Text style={[styles.gymTitle, { color: colors.primary }]} numberOfLines={1}>
                {gymInfo.gymName || 'EZTRACK'}
              </Text>
              {title && (
                <View style={styles.pageBreadcrumb}>
                  <Ionicons name="chevron-forward" size={12} color={theme.colors.textDim} style={{ marginHorizontal: 4 }} />
                  <Text style={[styles.pageTitle, { color: theme.colors.text }]} numberOfLines={1}>
                    {title}
                  </Text>
                </View>
              )}
            </View>
          )}
        </View>

        <View style={styles.rightContainer}>
          {waitingCount > 0 && (
            <TouchableOpacity
              testID="sync-badge"
              onPress={openSyncStatus}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel={`${waitingCount} waiting to sync`}
              style={[
                styles.syncBadge,
                {
                  backgroundColor: failedCount > 0 ? colors.dangerBg : colors.warningBg,
                  borderColor: failedCount > 0 ? 'rgba(239, 68, 68, 0.35)' : 'rgba(245, 158, 11, 0.35)',
                },
              ]}
            >
              <Ionicons
                name={failedCount > 0 ? 'alert-circle' : isSyncing ? 'sync' : 'cloud-upload-outline'}
                size={12}
                color={failedCount > 0 ? colors.danger : colors.warning}
                style={{ marginRight: 4 }}
              />
              <Text
                style={[
                  styles.syncBadgeText,
                  { color: failedCount > 0 ? colors.danger : colors.warning },
                ]}
                numberOfLines={1}
              >
                {waitingCount} waiting to sync
              </Text>
            </TouchableOpacity>
          )}

          {rightAction ? (
            rightAction
          ) : (
            <View style={styles.userBadge}>
              <View style={styles.avatarCircle}>
                <Text style={styles.avatarText}>
                  {currentUser?.fullName?.charAt(0) || currentUser?.username?.charAt(0) || 'A'}
                </Text>
              </View>
            </View>
          )}
        </View>
      </View>

      <OfflineBanner onPress={openSyncStatus} />
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    zIndex: 10,
  },
  header: {
    paddingBottom: 12,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
    zIndex: 10,
  },
  leftContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
  },
  menuButton: {
    marginRight: 14,
    padding: 2,
  },
  logo: {
    height: 32,
    width: 110,
  },
  titleWrapper: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 1,
  },
  gymTitle: {
    fontSize: 18,
    fontWeight: '800',
    letterSpacing: -0.3,
  },
  pageBreadcrumb: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  pageTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  rightContainer: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  syncBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 9999,
    borderWidth: 1,
    marginRight: 8,
    maxWidth: 155,
  },
  syncBadgeText: {
    fontSize: 11,
    fontWeight: '700',
  },
  userBadge: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  avatarCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '700',
  },
});
