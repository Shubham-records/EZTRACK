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
import BmiCalculatorScreen from '../screens/bmi/BmiCalculatorScreen';
import StaffScreen from '../screens/staff/StaffScreen';
import SyncStatusScreen from '../screens/sync/SyncStatusScreen';

const Stack = createNativeStackNavigator();

export default function AppNavigator() {
  const { isAuthenticated, isLoading, userRole } = useAuth();
  const { theme } = useTheme();
  const isStaff = userRole === 'STAFF';
  const canViewStaff = userRole === 'OWNER' || userRole === 'MANAGER';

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
            {!isStaff && (
              <Stack.Screen
                name="Supplements"
                component={SupplementsScreen}
                options={{ animation: 'slide_from_right' }}
              />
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
            <Stack.Screen
              name="SyncStatus"
              component={SyncStatusScreen}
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
