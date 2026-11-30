import React, { useState } from 'react';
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
import { getBaseUrl, setBaseUrl, api } from '../../services/api';
import Header from '../../components/Header';
import Input from '../../components/Input';
import Button from '../../components/Button';
import MobileDrawer from '../../components/MobileDrawer';
import AccessDenied from '../../components/AccessDenied';
import { colors } from '../../theme/colors';

export default function SettingsScreen({ navigation }) {
  const { theme, isDark, toggleTheme } = useTheme();
  const { currentUser, userRole, gymInfo, logout } = useAuth();
  const { showToast } = useToast();

  const [apiUrl, setApiUrlState] = useState(getBaseUrl());
  const [testingConnection, setTestingConnection] = useState(false);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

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
    Alert.alert(
      'Log Out',
      'Are you sure you want to log out of EZTRACK?',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Log Out', style: 'destructive', onPress: logout },
      ]
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header
        title="Settings"
        onOpenDrawer={() => setIsDrawerOpen(true)}
      />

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
        {/* Profile Card */}
        <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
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
                <Text style={[styles.roleText, { color: colors.primary }]}>{userRole || 'STAFF'}</Text>
              </View>
            </View>
          </View>
        </View>

        {/* Gym Information */}
        <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
          <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Gym Profile</Text>

          <View style={styles.settingItem}>
            <Text style={[styles.itemLabel, { color: theme.colors.textDim }]}>Gym Name</Text>
            <Text style={[styles.itemValue, { color: theme.colors.text }]}>{gymInfo.gymName || 'EZTRACK'}</Text>
          </View>

          {gymInfo.slogan ? (
            <View style={styles.settingItem}>
              <Text style={[styles.itemLabel, { color: theme.colors.textDim }]}>Slogan</Text>
              <Text style={[styles.itemValue, { color: theme.colors.text }]}>{gymInfo.slogan}</Text>
            </View>
          ) : null}
        </View>

        {/* Server & Network Configuration (OWNER only) */}
        {userRole === 'OWNER' && (
          <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
            <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Server & API Configuration</Text>
            <Text style={[styles.sectionDesc, { color: theme.colors.textDim }]}>
              Change the backend host if testing on physical phone or emulator:
            </Text>

            <Input
              label="Backend API Base URL"
              value={apiUrl}
              onChangeText={setApiUrlState}
              placeholder="http://192.168.1.X:8000"
              autoCapitalize="none"
              hint="e.g. http://10.0.2.2:8000 for Android or http://192.168.X.X:8000 for physical device"
            />

            <View style={styles.buttonRow}>
              <Button
                title="Save URL"
                onPress={handleSaveApiUrl}
                style={{ flex: 1, marginRight: 8 }}
              />
              <Button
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
        <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
          <Text style={[styles.sectionTitle, { color: theme.colors.text }]}>Preferences</Text>

          <View style={styles.switchRow}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.switchTitle, { color: theme.colors.text }]}>Dark Theme</Text>
              <Text style={[styles.switchDesc, { color: theme.colors.textDim }]}>
                High-contrast sleek aesthetic
              </Text>
            </View>
            <Switch
              value={isDark}
              onValueChange={toggleTheme}
              thumbColor={isDark ? colors.primary : '#f4f3f4'}
              trackColor={{ false: '#767577', true: `${colors.primary}50` }}
            />
          </View>
        </View>

        {/* Log Out */}
        <Button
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
    marginBottom: 14,
  },
  settingItem: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 0.5,
    borderBottomColor: '#27272a',
  },
  itemLabel: {
    fontSize: 13,
  },
  itemValue: {
    fontSize: 13,
    fontWeight: '600',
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
