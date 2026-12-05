import React from 'react';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { Ionicons } from '@expo/vector-icons';
import { Platform } from 'react-native';
import { useTheme } from '../context/ThemeContext';
import { useAuth } from '../context/AuthContext';
import { colors } from '../theme/colors';

// Screens
import DashboardScreen from '../screens/dashboard/DashboardScreen';
import MembersScreen from '../screens/members/MembersScreen';
import BillingScreen from '../screens/billing/BillingScreen';
import SupplementsScreen from '../screens/supplements/SupplementsScreen';
import FinanceScreen from '../screens/finance/FinanceScreen';

const Tab = createBottomTabNavigator();

export default function MainTabNavigator() {
  const { theme } = useTheme();
  const { userRole } = useAuth();
  const isStaff = userRole === 'STAFF';
  const canViewFinance = !isStaff;

  return (
    <Tab.Navigator
      initialRouteName="Dashboard"
      screenOptions={({ route }) => ({
        headerShown: false,
        tabBarShowLabel: true,
        tabBarStyle: {
          backgroundColor: theme.colors.surface,
          borderTopColor: theme.colors.border,
          borderTopWidth: 1,
          height: Platform.OS === 'ios' ? 88 : 64,
          paddingTop: 8,
          paddingBottom: Platform.OS === 'ios' ? 28 : 10,
        },
        tabBarActiveTintColor: colors.primary,
        tabBarInactiveTintColor: theme.colors.textDim,
        tabBarLabelStyle: {
          fontSize: 11,
          fontWeight: '600',
        },
        tabBarIcon: ({ focused, color, size }) => {
          let iconName;
          if (route.name === 'Dashboard') {
            iconName = focused ? 'grid' : 'grid-outline';
          } else if (route.name === 'Members') {
            iconName = focused ? 'people' : 'people-outline';
          } else if (route.name === 'Billing') {
            iconName = focused ? 'card' : 'card-outline';
          } else if (route.name === 'Supplements') {
            iconName = focused ? 'cube' : 'cube-outline';
          } else if (route.name === 'Finance') {
            iconName = focused ? 'cash' : 'cash-outline';
          }
          return <Ionicons name={iconName} size={size} color={color} />;
        },
      })}
    >
      <Tab.Screen name="Billing" component={BillingScreen} />
      {!isStaff && <Tab.Screen name="Members" component={MembersScreen} />}
      <Tab.Screen name="Dashboard" component={DashboardScreen} />
      {!isStaff && (
        <Tab.Screen
          name="Supplements"
          component={SupplementsScreen}
          options={{ tabBarLabel: 'Stock' }}
        />
      )}
      {canViewFinance && <Tab.Screen name="Finance" component={FinanceScreen} />}
    </Tab.Navigator>
  );
}
