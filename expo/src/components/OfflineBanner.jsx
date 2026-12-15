import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSync } from '../context/SyncContext';
import { colors } from '../theme/colors';

export default function OfflineBanner({ onPress }) {
  const { isOnline, waitingCount } = useSync();

  if (isOnline) return null;

  const Container = onPress ? TouchableOpacity : View;

  return (
    <Container
      testID="offline-banner"
      activeOpacity={0.85}
      onPress={onPress}
      style={styles.banner}
      accessibilityRole="alert"
      accessibilityLabel="Offline mode"
    >
      <Ionicons name="cloud-offline-outline" size={14} color={colors.warning} style={styles.icon} />
      <Text style={styles.text} numberOfLines={1}>
        {waitingCount > 0
          ? `No internet connection — ${waitingCount} waiting to sync`
          : 'No internet connection — changes will sync automatically'}
      </Text>
    </Container>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(245, 158, 11, 0.14)',
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(245, 158, 11, 0.3)',
    paddingVertical: 5,
    paddingHorizontal: 12,
  },
  icon: {
    marginRight: 6,
  },
  text: {
    color: colors.warning,
    fontSize: 11,
    fontWeight: '600',
  },
});
