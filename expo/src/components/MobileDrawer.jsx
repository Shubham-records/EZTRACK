import React, { useRef, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Pressable,
  Modal,
  ScrollView,
  Animated,
  Dimensions,
  Image,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../context/ThemeContext';
import { useAuth } from '../context/AuthContext';
import { useSync } from '../context/SyncContext';
import { colors } from '../theme/colors';

const { width } = Dimensions.get('window');
const DRAWER_WIDTH = Math.min(width * 0.8, 320);

export default function MobileDrawer({
  isOpen,
  onClose,
  navigation,
  currentRoute = 'Dashboard',
}) {
  const insets = useSafeAreaInsets();
  const { theme, isDark, toggleTheme } = useTheme();
  const { currentUser, userRole, gymInfo, gymLogoUrl, logout } = useAuth();
  const { waitingCount, failedCount } = useSync();
  const slideAnim = useRef(new Animated.Value(-DRAWER_WIDTH)).current;
  const fadeAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (isOpen) {
      Animated.parallel([
        Animated.timing(slideAnim, {
          toValue: 0,
          duration: 260,
          useNativeDriver: true,
        }),
        Animated.timing(fadeAnim, {
          toValue: 1,
          duration: 260,
          useNativeDriver: true,
        }),
      ]).start();
    } else {
      Animated.parallel([
        Animated.timing(slideAnim, {
          toValue: -DRAWER_WIDTH,
          duration: 220,
          useNativeDriver: true,
        }),
        Animated.timing(fadeAnim, {
          toValue: 0,
          duration: 220,
          useNativeDriver: true,
        }),
      ]).start();
    }
  }, [isOpen, slideAnim, fadeAnim]);

  const isStaff = userRole === 'STAFF';
  const canViewFinance = !isStaff;
  const navItems = [
    { name: 'Dashboard', label: 'Dashboard', icon: 'grid-outline', route: 'Dashboard' },
    ...(!isStaff
      ? [{ name: 'Members', label: 'Members Directory', icon: 'people-outline', route: 'Members' }]
      : []),
    { name: 'Billing', label: 'Billing & POS', icon: 'card-outline', route: 'Billing' },
    ...(!isStaff
      ? [{ name: 'Supplements', label: 'Supplements', icon: 'cube-outline', route: 'Supplements' }]
      : []),
    ...(canViewFinance
      ? [{ name: 'Finance', label: 'Invoices & Expenses', icon: 'cash-outline', route: 'Finance' }]
      : []),
    ...(userRole === 'OWNER' || userRole === 'MANAGER'
      ? [{ name: 'Khata', label: 'Khata', icon: 'book-outline', route: 'Khata' }]
      : []),
    ...(userRole === 'OWNER' || userRole === 'MANAGER'
      ? [{ name: 'Analytics', label: 'Analytics', icon: 'stats-chart-outline', route: 'Analytics' }]
      : []),
    { name: 'BMI', label: 'BMI & Diet Calc', icon: 'fitness-outline', route: 'BmiCalculator' },
    { name: 'SyncStatus', label: 'Sync Queue', icon: 'cloud-upload-outline', route: 'SyncStatus' },
    ...(userRole === 'OWNER' || userRole === 'MANAGER'
      ? [{ name: 'Staff', label: 'Staff Management', icon: 'shield-checkmark-outline', route: 'Staff' }]
      : []),
    ...(!isStaff
      ? [{ name: 'Settings', label: 'Settings & Config', icon: 'settings-outline', route: 'Settings' }]
      : []),
    // Owner only: the gym's EZTRACK plan, coupons and renewal.
    ...(userRole === 'OWNER'
      ? [{ name: 'Subscription', label: 'Subscription', icon: 'ribbon-outline', route: 'Subscription' }]
      : []),
    ...(userRole === 'OWNER'
      ? [{ name: 'AuditLogs', label: 'Audit Logs', icon: 'time-outline', route: 'AuditLogs' }]
      : []),
  ];

  const TAB_ROUTES = ['Billing', 'Members', 'Dashboard', 'Supplements', 'Finance'];

  const handleNavigate = (route) => {
    onClose();
    if (!navigation || !route) return;

    if (TAB_ROUTES.includes(route)) {
      const state = navigation.getState?.();
      const currentRouteNames = state?.routeNames || [];
      if (currentRouteNames.includes(route)) {
        navigation.navigate(route);
      } else {
        navigation.navigate('MainTabs', { screen: route });
      }
    } else {
      navigation.navigate(route);
    }
  };

  const handleLogout = async () => {
    onClose();
    await logout();
  };

  if (!isOpen) return null;

  return (
    <Modal
      visible={isOpen}
      transparent
      statusBarTranslucent
      animationType="none"
      onRequestClose={onClose}
    >
      <View style={styles.root}>
        {/* Dim Backdrop (visual only) */}
        <Animated.View pointerEvents="none" style={[styles.backdrop, { opacity: fadeAnim }]} />

        {/* Full-screen tap target behind the drawer */}
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityLabel="Close navigation drawer"
        />

      {/* Slide-out Drawer Panel */}
      <Animated.View
        style={[
          styles.drawer,
          {
            width: DRAWER_WIDTH,
            backgroundColor: theme.colors.surface,
            borderRightColor: theme.colors.border,
            paddingTop: insets.top + 16,
            paddingBottom: insets.bottom + 16,
            transform: [{ translateX: slideAnim }],
          },
        ]}
      >
        {/* Drawer Header */}
        <View style={[styles.drawerHeader, { borderBottomColor: theme.colors.border }]}>
          <View style={styles.gymBrandRow}>
            {gymLogoUrl ? (
              <Image source={{ uri: gymLogoUrl }} style={styles.logo} resizeMode="contain" />
            ) : (
              <View style={styles.logoPlaceholder}>
                <Ionicons name="barbell" size={20} color={colors.primary} />
              </View>
            )}
            <View style={{ flex: 1, marginLeft: 10 }}>
              <Text style={[styles.gymNameText, { color: theme.colors.text }]} numberOfLines={1}>
                {gymInfo.gymName || 'EZTRACK'}
              </Text>
              {gymInfo.slogan ? (
                <Text style={[styles.sloganText, { color: theme.colors.textDim }]} numberOfLines={1}>
                  {gymInfo.slogan}
                </Text>
              ) : null}
            </View>
          </View>
          <TouchableOpacity onPress={onClose} style={styles.closeBtn} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
            <Ionicons name="close" size={22} color={theme.colors.textMuted} />
          </TouchableOpacity>
        </View>

        {/* User Card */}
        <TouchableOpacity
          testID="drawer-my-account"
          activeOpacity={0.7}
          onPress={() => handleNavigate('MyAccount')}
          accessibilityRole="button"
          accessibilityLabel="Open My Account"
          style={[styles.userCard, { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border }]}
        >
          <View style={styles.userAvatar}>
            <Text style={styles.avatarInitial}>
              {currentUser?.fullName?.charAt(0) || currentUser?.username?.charAt(0) || 'U'}
            </Text>
          </View>
          <View style={{ flex: 1, marginLeft: 10 }}>
            <Text style={[styles.userName, { color: theme.colors.text }]} numberOfLines={1}>
              {currentUser?.fullName || currentUser?.username || 'User'}
            </Text>
            <Text style={[styles.userRole, { color: colors.primary }]}>
              {userRole || 'STAFF'}
            </Text>
          </View>
          <Ionicons name="chevron-forward" size={18} color={theme.colors.textDim} />
        </TouchableOpacity>

        {/* Navigation List */}
        <ScrollView style={styles.navScroll} showsVerticalScrollIndicator={false}>
          {navItems.map((item) => {
            const isActive = currentRoute === item.route;
            return (
              <TouchableOpacity
                key={item.name}
                testID={`drawer-nav-${item.name.toLowerCase()}`}
                activeOpacity={0.7}
                onPress={() => handleNavigate(item.route)}
                style={[
                  styles.navItem,
                  isActive && {
                    backgroundColor: colors.primaryMuted,
                  },
                ]}
              >
                <Ionicons
                  name={item.icon}
                  size={20}
                  color={isActive ? colors.primary : theme.colors.textMuted}
                  style={styles.navIcon}
                />
                <Text
                  style={[
                    styles.navLabel,
                    {
                      color: isActive ? colors.primary : theme.colors.text,
                      fontWeight: isActive ? '700' : '500',
                    },
                  ]}
                >
                  {item.label}
                </Text>
                {item.name === 'SyncStatus' && waitingCount > 0 && (
                  <View
                    style={[
                      styles.drawerCountPill,
                      { backgroundColor: failedCount > 0 ? colors.dangerBg : colors.warningBg },
                    ]}
                  >
                    <Text
                      style={[
                        styles.drawerCountText,
                        { color: failedCount > 0 ? colors.danger : colors.warning },
                      ]}
                    >
                      {waitingCount}
                    </Text>
                  </View>
                )}
                {isActive && (
                  <View style={[styles.activeIndicator, { backgroundColor: colors.primary }]} />
                )}
              </TouchableOpacity>
            );
          })}
        </ScrollView>

        {/* Footer Actions */}
        <View style={[styles.footer, { borderTopColor: theme.colors.border }]}>
          <TouchableOpacity
            style={styles.footerButton}
            onPress={toggleTheme}
            activeOpacity={0.7}
          >
            <Ionicons
              name={isDark ? 'sunny-outline' : 'moon-outline'}
              size={20}
              color={theme.colors.textMuted}
            />
            <Text style={[styles.footerButtonText, { color: theme.colors.text }]}>
              {isDark ? 'Light Theme' : 'Dark Theme'}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            testID="drawer-logout-btn"
            style={[styles.footerButton, { marginTop: 8 }]}
            onPress={handleLogout}
            activeOpacity={0.7}
          >
            <Ionicons name="log-out-outline" size={20} color={colors.danger} />
            <Text style={[styles.footerButtonText, { color: colors.danger, fontWeight: '600' }]}>
              Log Out
            </Text>
          </TouchableOpacity>
        </View>
      </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
  },
  drawer: {
    height: '100%',
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    borderRightWidth: 1,
    shadowColor: '#000',
    shadowOffset: { width: 4, height: 0 },
    shadowOpacity: 0.35,
    shadowRadius: 12,
    elevation: 16,
  },
  drawerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 16,
    borderBottomWidth: 1,
  },
  gymBrandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
  },
  logoPlaceholder: {
    width: 36,
    height: 36,
    borderRadius: 8,
    backgroundColor: colors.primaryMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  logo: {
    height: 32,
    width: 90,
  },
  gymNameText: {
    fontSize: 16,
    fontWeight: '800',
    letterSpacing: -0.3,
  },
  sloganText: {
    fontSize: 11,
    marginTop: 1,
  },
  closeBtn: {
    padding: 6,
  },
  userCard: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 16,
    marginTop: 14,
    marginBottom: 8,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  userAvatar: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarInitial: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '700',
  },
  userName: {
    fontSize: 14,
    fontWeight: '600',
  },
  userRole: {
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginTop: 1,
  },
  navScroll: {
    flex: 1,
    paddingHorizontal: 12,
    marginTop: 8,
  },
  navItem: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: 10,
    marginBottom: 4,
  },
  navIcon: {
    marginRight: 12,
  },
  navLabel: {
    fontSize: 14,
    flex: 1,
  },
  activeIndicator: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  drawerCountPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 9999,
    marginRight: 6,
  },
  drawerCountText: {
    fontSize: 11,
    fontWeight: '700',
  },
  footer: {
    paddingHorizontal: 16,
    paddingTop: 12,
    borderTopWidth: 1,
  },
  footerButton: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 8,
  },
  footerButtonText: {
    marginLeft: 12,
    fontSize: 14,
  },
});
