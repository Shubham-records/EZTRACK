import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Image, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../context/ThemeContext';
import { useAuth } from '../context/AuthContext';
import { colors } from '../theme/colors';

export default function Header({
  title,
  onOpenDrawer,
  rightAction,
}) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { gymInfo, gymLogoUrl, currentUser } = useAuth();

  return (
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
  );
}

const styles = StyleSheet.create({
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
