import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../context/ThemeContext';
import { colors } from '../theme/colors';

export default function AccessDenied({
  title = 'You do not have access to this',
  detail,
  compact = false,
}) {
  const { theme } = useTheme();

  return (
    <View
      style={[
        compact ? styles.compactCard : styles.fullContainer,
        compact && {
          backgroundColor: theme.colors.card,
          borderColor: theme.colors.cardBorder,
        },
      ]}
    >
      <View style={[styles.iconBadge, { backgroundColor: `${colors.danger}15` }]}>
        <Ionicons name="lock-closed-outline" size={compact ? 26 : 38} color={colors.danger} />
      </View>
      <Text style={[styles.title, { color: theme.colors.text }, compact && styles.compactTitle]}>
        {title}
      </Text>
      {detail ? (
        <Text style={[styles.subtitle, { color: theme.colors.textDim }]}>
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  fullContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    paddingVertical: 56,
  },
  compactCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 20,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
  },
  iconBadge: {
    width: 60,
    height: 60,
    borderRadius: 30,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  title: {
    fontSize: 16,
    fontWeight: '700',
    textAlign: 'center',
  },
  compactTitle: {
    fontSize: 14,
  },
  subtitle: {
    fontSize: 13,
    textAlign: 'center',
    marginTop: 6,
    lineHeight: 18,
  },
});
