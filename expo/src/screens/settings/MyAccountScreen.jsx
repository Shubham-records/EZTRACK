import React, { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import Header from '../../components/Header';
import Badge from '../../components/Badge';
import MobileDrawer from '../../components/MobileDrawer';
import { colors } from '../../theme/colors';

export default function MyAccountScreen({ navigation }) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { currentUser, userRole, gymInfo, isPrimaryOwner } = useAuth();
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  const displayName = currentUser?.fullName || currentUser?.username || 'User';
  const avatarLetter = (
    currentUser?.fullName?.charAt(0) ||
    currentUser?.username?.charAt(0) ||
    'U'
  ).toUpperCase();
  const displayGymName = currentUser?.gymname || gymInfo?.gymName || 'EZTRACK';
  const displayRole = userRole || currentUser?.role || 'STAFF';

  const rows = [
    ...(isPrimaryOwner
      ? [
          {
            key: 'gymName',
            testID: 'my-account-row-gym-name',
            icon: 'business-outline',
            label: 'Gym Name',
            value: displayGymName,
            editable: true,
          },
        ]
      : []),
    {
      key: 'username',
      testID: 'my-account-row-username',
      icon: 'person-outline',
      label: 'Username',
      value: currentUser?.username || '-',
      editable: isPrimaryOwner,
    },
    {
      key: 'email',
      testID: 'my-account-row-email',
      icon: 'mail-outline',
      label: 'Email',
      value: (currentUser?.loginEmail === undefined ? currentUser?.email : currentUser.loginEmail) || '-',
      editable: isPrimaryOwner,
    },
    {
      key: 'password',
      testID: 'my-account-row-password',
      icon: 'lock-closed-outline',
      label: 'Password',
      value: '••••••••',
      editable: true,
    },
  ];

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header title="My Account" onOpenDrawer={() => setIsDrawerOpen(true)} />

      <MobileDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        navigation={navigation}
        currentRoute="MyAccount"
      />

      <ScrollView
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: Math.max(insets.bottom, 20) + 24 },
        ]}
        showsVerticalScrollIndicator={false}
      >
        {/* Profile Header */}
        <View
          testID="my-account-profile-card"
          style={[
            styles.card,
            styles.profileCard,
            { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
          ]}
        >
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>{avatarLetter}</Text>
          </View>
          <View style={styles.profileInfo}>
            <Text style={[styles.profileName, { color: theme.colors.text }]} numberOfLines={1}>
              {displayName}
            </Text>
            <View style={styles.badgeWrap}>
              <Badge
                label={isPrimaryOwner ? 'Primary Owner' : displayRole}
                type={
                  displayRole === 'OWNER'
                    ? 'primary'
                    : displayRole === 'MANAGER'
                    ? 'info'
                    : 'warning'
                }
                size="sm"
              />
            </View>
          </View>
        </View>

        {/* Account Rows */}
        <View
          style={[
            styles.card,
            { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
          ]}
        >
          {rows.map((row, idx) => {
            const rowStyle = [
              styles.menuRow,
              idx < rows.length - 1 && {
                borderBottomWidth: 1,
                borderBottomColor: theme.colors.border,
              },
            ];

            const content = (
              <>
                <View style={[styles.menuIconWrap, { backgroundColor: colors.primaryMuted }]}>
                  <Ionicons name={row.icon} size={18} color={colors.primary} />
                </View>
                <View style={styles.menuBody}>
                  <Text style={[styles.menuTitle, { color: theme.colors.text }]}>
                    {row.label}
                  </Text>
                  <Text
                    style={[styles.menuValue, { color: theme.colors.textDim }]}
                    numberOfLines={1}
                  >
                    {row.value}
                  </Text>
                </View>
                {row.editable ? (
                  <Ionicons name="chevron-forward" size={18} color={theme.colors.textDim} />
                ) : null}
              </>
            );

            if (!row.editable) {
              return (
                <View key={row.key} testID={row.testID} style={rowStyle}>
                  {content}
                </View>
              );
            }

            return (
              <TouchableOpacity
                key={row.key}
                testID={row.testID}
                activeOpacity={0.7}
                accessibilityRole="button"
                accessibilityLabel={row.label}
                onPress={() => navigation.navigate('MyAccountEdit', { field: row.key })}
                style={rowStyle}
              >
                {content}
              </TouchableOpacity>
            );
          })}
        </View>

        {!isPrimaryOwner && (
          <View
            testID="my-account-readonly-notice"
            style={[
              styles.noticeBox,
              { backgroundColor: colors.infoBg, borderColor: 'rgba(59, 130, 246, 0.35)' },
            ]}
          >
            <Ionicons name="information-circle-outline" size={16} color={colors.info} />
            <Text style={[styles.noticeText, { color: colors.info }]}>
              Ask the owner or a manager to change your username or email.
            </Text>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollContent: {
    padding: 16,
    gap: 16,
  },
  card: {
    borderRadius: 16,
    paddingHorizontal: 18,
    paddingVertical: 6,
    borderWidth: 1,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.12,
    shadowRadius: 6,
    elevation: 3,
  },
  profileCard: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
  },
  avatar: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    color: '#ffffff',
    fontSize: 20,
    fontWeight: '800',
  },
  profileInfo: {
    flex: 1,
    marginLeft: 14,
  },
  profileName: {
    fontSize: 16,
    fontWeight: '700',
  },
  badgeWrap: {
    marginTop: 4,
  },
  menuRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    gap: 12,
  },
  menuIconWrap: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  menuBody: {
    flex: 1,
  },
  menuTitle: {
    fontSize: 14,
    fontWeight: '600',
  },
  menuValue: {
    fontSize: 12,
    marginTop: 1,
  },
  noticeBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  noticeText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
  },
});
