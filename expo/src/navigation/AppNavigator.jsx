import React from 'react';
import { View, ActivityIndicator, StyleSheet } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import { colors } from '../theme/colors';

// Navigators & Screens
import LoginScreen from '../screens/auth/LoginScreen';
import ForgotPasswordScreen from '../screens/auth/ForgotPasswordScreen';
import MainTabNavigator from './MainTabNavigator';
import SupplementsScreen from '../screens/supplements/SupplementsScreen';
import SupplementDetailScreen from '../screens/supplements/SupplementDetailScreen';
import BmiCalculatorScreen from '../screens/bmi/BmiCalculatorScreen';
import StaffScreen from '../screens/staff/StaffScreen';
import AnalyticsScreen from '../screens/analytics/AnalyticsScreen';
import SearchResultsScreen from '../screens/search/SearchResultsScreen';
import SyncStatusScreen from '../screens/sync/SyncStatusScreen';
import MemberDetailScreen from '../screens/members/MemberDetailScreen';
import KhataScreen from '../screens/khata/KhataScreen';
import AuditLogsScreen from '../screens/audit/AuditLogsScreen';
import SettingsScreen from '../screens/settings/SettingsScreen';
import MyAccountScreen from '../screens/settings/MyAccountScreen';
import MyAccountEditScreen from '../screens/settings/MyAccountEditScreen';
import BranchDetailsSettingsScreen from '../screens/settings/BranchDetailsSettingsScreen';
import GeneralSettingsScreen from '../screens/settings/GeneralSettingsScreen';
import GstSettingsScreen from '../screens/settings/GstSettingsScreen';
import MemberPricingSettingsScreen from '../screens/settings/MemberPricingSettingsScreen';
import PtPricingSettingsScreen from '../screens/settings/PtPricingSettingsScreen';
import BillingSettingsScreen from '../screens/settings/BillingSettingsScreen';
import StockSettingsScreen from '../screens/settings/StockSettingsScreen';
import NotificationSettingsScreen from '../screens/settings/NotificationSettingsScreen';
import TermsSettingsScreen from '../screens/settings/TermsSettingsScreen';
import WhatsappTemplatesSettingsScreen from '../screens/settings/WhatsappTemplatesSettingsScreen';
import SubscriptionScreen from '../screens/settings/SubscriptionScreen';

const Stack = createNativeStackNavigator();

export default function AppNavigator() {
  const { isAuthenticated, isLoading, userRole } = useAuth();
  const { theme } = useTheme();
  const isStaff = userRole === 'STAFF';
  const canViewStaff = userRole === 'OWNER' || userRole === 'MANAGER';
  const canViewKhata = userRole === 'OWNER' || userRole === 'MANAGER';

  if (isLoading) {
    return (
      <View style={[styles.loadingContainer, { backgroundColor: theme.colors.background }]}>
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    );
  }

  return (
    <NavigationContainer>
      <Stack.Navigator
        screenOptions={{
          headerShown: false,
          animation: 'fade',
        }}
      >
        {!isAuthenticated ? (
          <>
            <Stack.Screen name="Login" component={LoginScreen} />
            <Stack.Screen
              name="ForgotPassword"
              component={ForgotPasswordScreen}
              options={{ animation: 'slide_from_right' }}
            />
          </>
        ) : (
          <>
            <Stack.Screen name="MainTabs" component={MainTabNavigator} />
            <Stack.Screen
              name="SearchResults"
              component={SearchResultsScreen}
              options={{ animation: 'slide_from_right' }}
            />
            {!isStaff && (
              <Stack.Screen
                name="Analytics"
                component={AnalyticsScreen}
                options={{ animation: 'slide_from_right' }}
              />
            )}
            {!isStaff && (
              <>
                <Stack.Screen
                  name="Supplements"
                  component={SupplementsScreen}
                  options={{ animation: 'slide_from_right' }}
                />
                <Stack.Screen
                  name="SupplementDetail"
                  component={SupplementDetailScreen}
                  options={{ animation: 'slide_from_right' }}
                />
                <Stack.Screen
                  name="MemberDetail"
                  component={MemberDetailScreen}
                  options={{ animation: 'slide_from_right' }}
                />
                <Stack.Screen
                  name="Settings"
                  component={SettingsScreen}
                  options={{ animation: 'slide_from_right' }}
                />
                <Stack.Screen
                  name="SettingsBranchDetails"
                  component={BranchDetailsSettingsScreen}
                  options={{ animation: 'slide_from_right' }}
                />
                <Stack.Screen
                  name="SettingsGeneral"
                  component={GeneralSettingsScreen}
                  options={{ animation: 'slide_from_right' }}
                />
                <Stack.Screen
                  name="SettingsGst"
                  component={GstSettingsScreen}
                  options={{ animation: 'slide_from_right' }}
                />
                <Stack.Screen
                  name="SettingsMemberPricing"
                  component={MemberPricingSettingsScreen}
                  options={{ animation: 'slide_from_right' }}
                />
                <Stack.Screen
                  name="SettingsPtPricing"
                  component={PtPricingSettingsScreen}
                  options={{ animation: 'slide_from_right' }}
                />
                <Stack.Screen
                  name="SettingsBilling"
                  component={BillingSettingsScreen}
                  options={{ animation: 'slide_from_right' }}
                />
                <Stack.Screen
                  name="SettingsStock"
                  component={StockSettingsScreen}
                  options={{ animation: 'slide_from_right' }}
                />
                <Stack.Screen
                  name="SettingsNotifications"
                  component={NotificationSettingsScreen}
                  options={{ animation: 'slide_from_right' }}
                />
                <Stack.Screen
                  name="SettingsTerms"
                  component={TermsSettingsScreen}
                  options={{ animation: 'slide_from_right' }}
                />
                <Stack.Screen
                  name="SettingsWhatsappTemplates"
                  component={WhatsappTemplatesSettingsScreen}
                  options={{ animation: 'slide_from_right' }}
                />
                <Stack.Screen
                  name="Subscription"
                  component={SubscriptionScreen}
                  options={{ animation: 'slide_from_right' }}
                />
              </>
            )}
            <Stack.Screen
              name="BmiCalculator"
              component={BmiCalculatorScreen}
              options={{ animation: 'slide_from_right' }}
            />
            {canViewStaff && (
              <Stack.Screen
                name="Staff"
                component={StaffScreen}
                options={{ animation: 'slide_from_right' }}
              />
            )}
            {canViewKhata && (
              <Stack.Screen
                name="Khata"
                component={KhataScreen}
                options={{ animation: 'slide_from_right' }}
              />
            )}
            {userRole === 'OWNER' && (
              <Stack.Screen
                name="AuditLogs"
                component={AuditLogsScreen}
                options={{ animation: 'slide_from_right' }}
              />
            )}
            <Stack.Screen
              name="SyncStatus"
              component={SyncStatusScreen}
              options={{ animation: 'slide_from_right' }}
            />
            <Stack.Screen
              name="MyAccount"
              component={MyAccountScreen}
              options={{ animation: 'slide_from_right' }}
            />
            <Stack.Screen
              name="MyAccountEdit"
              component={MyAccountEditScreen}
              options={{ animation: 'slide_from_right' }}
            />
          </>
        )}
      </Stack.Navigator>
    </NavigationContainer>
  );
}

const styles = StyleSheet.create({
  loadingContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
