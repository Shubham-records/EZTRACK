import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Switch,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useSync } from '../../context/SyncContext';
import { getBaseUrl, setBaseUrl, api } from '../../services/api';
import Header from '../../components/Header';
import Input from '../../components/Input';
import Button from '../../components/Button';
import MobileDrawer from '../../components/MobileDrawer';
import AccessDenied from '../../components/AccessDenied';
import { colors } from '../../theme/colors';
import { OfflineOnlineOnlyNotice } from './settingsShared';

const ADMIN_SECTIONS = [
  {
    route: 'SettingsBranchDetails',
    testID: 'settings-nav-branch-details',
    title: 'Branch Details',
    subtitle: 'Locations, contacts & branch logos',
    icon: 'business-outline',
  },
  {
    route: 'SettingsGeneral',
    testID: 'settings-nav-general',
    title: 'General',
    subtitle: 'Currency, date format, expiry & grace',
    icon: 'options-outline',
  },
  {
    route: 'SettingsGst',
    testID: 'settings-nav-gst',
    title: 'GST & Tax',
    subtitle: 'GST rates, GSTIN & HSN codes',
    icon: 'receipt-outline',
  },
  {
    route: 'SettingsMemberPricing',
    testID: 'settings-nav-member-pricing',
    title: 'Member Pricing',
    subtitle: 'Membership plans & rate matrix',
    icon: 'pricetag-outline',
  },
  {
    route: 'SettingsPtPricing',
    testID: 'settings-nav-pt-pricing',
    title: 'PT Pricing',
    subtitle: 'Personal training toggle & rate matrix',
    icon: 'barbell-outline',
  },
  {
    route: 'SettingsBilling',
    testID: 'settings-nav-billing',
    title: 'Billing & Invoices',
    subtitle: 'Prefixes, admission fees & invoice logo',
    icon: 'document-text-outline',
  },
  {
    route: 'SettingsStock',
    testID: 'settings-nav-stock',
    title: 'Stock Settings',
    subtitle: 'Low stock threshold & expiry warning',
    icon: 'cube-outline',
  },
  {
    route: 'SettingsNotifications',
    testID: 'settings-nav-notifications',
    title: 'Notifications',
    subtitle: 'WhatsApp expiry reminder settings',
    icon: 'notifications-outline',
  },
  {
    route: 'SettingsTerms',
    testID: 'settings-nav-terms',
    title: 'Terms & Conditions',
    subtitle: 'Manage billing & invoice terms',
    icon: 'list-outline',
  },
  {
    route: 'SettingsWhatsappTemplates',
    testID: 'settings-nav-whatsapp',
    title: 'WhatsApp Templates',
    subtitle: 'Message templates & live preview',
    icon: 'logo-whatsapp',
  },
];

export default function SettingsScreen({ navigation }) {
  const { theme, isDark, toggleTheme } = useTheme();
  const { currentUser, userRole, gymInfo, logout } = useAuth();
  const { showToast } = useToast();
  const { probeReachability } = useSync();

  const [apiUrl, setApiUrlState] = useState(getBaseUrl());
  const [testingConnection, setTestingConnection] = useState(false);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  useEffect(() => {
    if (!navigation?.addListener) return;
    const unsubscribe = navigation.addListener('focus', () => {
      probeReachability?.();
    });
    return unsubscribe;
  }, [navigation, probeReachability]);

  const handleSaveApiUrl = async () => {
    if (!apiUrl.trim()) {
      showToast('API URL cannot be empty', 'error');
      return;
    }
    await setBaseUrl(apiUrl.trim());
    showToast('Backend API URL updated successfully', 'success');
  };

  const handleTestConnection = async () => {
    setTestingConnection(true);
    try {
      const res = await api.get('/api/dashboard/stats');
      if (res.status === 200 || res.status === 401) {
        showToast('Server connected successfully!', 'success');
      } else {
        showToast(`Server returned status ${res.status}`, 'warning');
      }
    } catch (e) {
      showToast('Could not reach backend server', 'error');
    } finally {
      setTestingConnection(false);
    }
  };

  const handleConfirmLogout = () => {
    Alert.alert('Log Out', 'Are you sure you want to log out of EZTRACK?', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Log Out', style: 'destructive', onPress: logout },
    ]);
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header title="Settings" onOpenDrawer={() => setIsDrawerOpen(true)} />

      <MobileDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        navigation={navigation}
        currentRoute="Settings"
      />

      {userRole === 'STAFF' ? (
        <AccessDenied detail="Settings are only available to managers and owners." />
      ) : (
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          <OfflineOnlineOnlyNotice />
          {/* Profile Card */}
          <View
            style={[
              styles.card,
              { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
            ]}
          >
            <View style={styles.profileHeader}>
              <View style={styles.profileAvatar}>
                <Text style={styles.profileAvatarText}>
                  {currentUser?.fullName?.charAt(0) || currentUser?.username?.charAt(0) || 'U'}
                </Text>
              </View>
              <View style={{ flex: 1, marginLeft: 14 }}>
                <Text style={[styles.profileName, { color: theme.colors.text }]}>
                  {currentUser?.fullName || currentUser?.username || 'Gym Administrator'}
                </Text>
                <Text style={[styles.profileEmail, { color: theme.colors.textDim }]}>
                  {currentUser?.email || `@${currentUser?.username || 'user'}`}
                </Text>
                <View style={[styles.roleBadge, { backgroundColor: `${colors.primary}20` }]}>
                  <Text style={[styles.roleText, { color: colors.primary }]}>
                    {userRole || 'STAFF'}
                  </Text>
                </View>
              </View>
            </View>
          </View>

          {/* Gym Information */}
          <View
            style={[
              styles.card,
              { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
            ]}
          >
            <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Gym Profile</Text>

            <View style={[styles.settingItem, { borderBottomColor: theme.colors.border }]}>
              <Text style={[styles.itemLabel, { color: theme.colors.textDim }]}>Gym Name</Text>
              <Text style={[styles.itemValue, { color: theme.colors.text }]}>
                {gymInfo.gymName || 'EZTRACK'}
              </Text>
            </View>

            {gymInfo.slogan ? (
              <View style={[styles.settingItem, { borderBottomColor: theme.colors.border }]}>
                <Text style={[styles.itemLabel, { color: theme.colors.textDim }]}>Slogan</Text>
                <Text style={[styles.itemValue, { color: theme.colors.text }]}>
                  {gymInfo.slogan}
                </Text>
              </View>
            ) : null}
          </View>

          {/* Admin Configuration Sections (OWNER & MANAGER) */}
          <View
            style={[
              styles.card,
              { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
            ]}
          >
            <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>
              Gym & Billing Configuration
            </Text>
            <Text style={[styles.sectionDesc, { color: theme.colors.textDim }]}>
              Configure branches, pricing matrices, taxes, terms, and WhatsApp templates
            </Text>

            {ADMIN_SECTIONS.map((sec, idx) => (
              <TouchableOpacity
                key={sec.route}
                testID={sec.testID}
                activeOpacity={0.7}
                onPress={() => navigation.navigate(sec.route)}
                style={[
                  styles.menuRow,
                  idx < ADMIN_SECTIONS.length - 1 && {
                    borderBottomWidth: 1,
                    borderBottomColor: theme.colors.border,
                  },
                ]}
              >
                <View style={[styles.menuIconWrap, { backgroundColor: colors.primaryMuted }]}>
                  <Ionicons name={sec.icon} size={18} color={colors.primary} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.menuTitle, { color: theme.colors.text }]}>{sec.title}</Text>
                  <Text style={[styles.menuSub, { color: theme.colors.textDim }]}>
                    {sec.subtitle}
                  </Text>
                </View>
                <Ionicons name="chevron-forward" size={18} color={theme.colors.textDim} />
              </TouchableOpacity>
            ))}
          </View>

          {/* Audit Logs shortcut (OWNER only) */}
          {userRole === 'OWNER' && (
            <View
              style={[
                styles.card,
                { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
              ]}
            >
              <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>
                Security & Oversight
              </Text>
              <TouchableOpacity
                testID="settings-nav-audit-logs"
                activeOpacity={0.7}
                onPress={() => navigation.navigate('AuditLogs')}
                style={styles.menuRow}
              >
                <View style={[styles.menuIconWrap, { backgroundColor: colors.infoBg }]}>
                  <Ionicons name="time-outline" size={18} color={colors.info} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.menuTitle, { color: theme.colors.text }]}>Audit Logs</Text>
                  <Text style={[styles.menuSub, { color: theme.colors.textDim }]}>
                    Track system changes and field diffs
                  </Text>
                </View>
                <Ionicons name="chevron-forward" size={18} color={theme.colors.textDim} />
              </TouchableOpacity>
            </View>
          )}

          {/* Server & Network Configuration (OWNER only) */}
          {userRole === 'OWNER' && (
            <View
              style={[
                styles.card,
                { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
              ]}
            >
              <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>
                Server & API Configuration
              </Text>
              <Text style={[styles.sectionDesc, { color: theme.colors.textDim }]}>
                Change the backend host if testing on physical phone or emulator:
              </Text>

              <Input
                testID="settings-api-url-input"
                label="Backend API Base URL"
                value={apiUrl}
                onChangeText={setApiUrlState}
                placeholder="http://192.168.1.X:8000"
                autoCapitalize="none"
                hint="e.g. http://10.0.2.2:8000 for Android or http://192.168.X.X:8000 for physical device"
              />

              <View style={styles.buttonRow}>
                <Button
                  testID="settings-save-url-btn"
                  title="Save URL"
                  onPress={handleSaveApiUrl}
                  style={{ flex: 1, marginRight: 8 }}
                />
                <Button
                  testID="settings-test-ping-btn"
                  title="Test Ping"
                  variant="outline"
                  loading={testingConnection}
                  onPress={handleTestConnection}
                  style={{ flex: 1 }}
                />
              </View>
            </View>
          )}

          {/* Preferences */}
          <View
            style={[
              styles.card,
              { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
            ]}
          >
            <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Preferences</Text>

            <View style={styles.switchRow}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.switchTitle, { color: theme.colors.text }]}>Dark Theme</Text>
                <Text style={[styles.switchDesc, { color: theme.colors.textDim }]}>
                  High-contrast sleek aesthetic
                </Text>
              </View>
              <Switch
                testID="settings-dark-theme-switch"
                value={isDark}
                onValueChange={toggleTheme}
                thumbColor={isDark ? colors.primary : '#f4f3f4'}
                trackColor={{ false: '#767577', true: `${colors.primary}50` }}
              />
            </View>
          </View>

          {/* Log Out */}
          <Button
            testID="settings-signout-btn"
            title="Sign Out of EZTRACK"
            variant="danger"
            icon={<Ionicons name="log-out-outline" size={18} color="#fff" />}
            onPress={handleConfirmLogout}
            style={{ marginTop: 8 }}
          />

          <Text style={[styles.appVersion, { color: theme.colors.textDim }]}>
            EZTRACK Mobile v1.0.0 • iOS & Android
          </Text>
        </ScrollView>
      )}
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
    padding: 18,
    borderWidth: 1,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 6,
    elevation: 3,
  },
  profileHeader: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  profileAvatar: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  profileAvatarText: {
    color: '#ffffff',
    fontSize: 22,
    fontWeight: '800',
  },
  profileName: {
    fontSize: 17,
    fontWeight: '700',
  },
  profileEmail: {
    fontSize: 13,
    marginTop: 2,
  },
  roleBadge: {
    alignSelf: 'flex-start',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
    marginTop: 6,
  },
  roleText: {
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.5,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: -0.2,
    marginBottom: 4,
  },
  sectionDesc: {
    fontSize: 12,
    marginBottom: 12,
  },
  settingItem: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 0.5,
  },
  itemLabel: {
    fontSize: 13,
  },
  itemValue: {
    fontSize: 13,
    fontWeight: '600',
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
  menuTitle: {
    fontSize: 14,
    fontWeight: '600',
  },
  menuSub: {
    fontSize: 12,
    marginTop: 1,
  },
  buttonRow: {
    flexDirection: 'row',
    marginTop: 8,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 6,
  },
  switchTitle: {
    fontSize: 14,
    fontWeight: '600',
  },
  switchDesc: {
    fontSize: 12,
    marginTop: 2,
  },
  appVersion: {
    textAlign: 'center',
    fontSize: 12,
    marginTop: 12,
    marginBottom: 24,
  },
});
