import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../context/ThemeContext';
import { colors } from '../theme/colors';

export default function StatCard({
  title,
  value,
  subtext,
  trendValue,
  type = 'primary', // 'primary' | 'success' | 'danger' | 'warning'
  icon = 'people',
  style,
}) {
  const { theme } = useTheme();

  const getMetricColor = () => {
    switch (type) {
      case 'success':
        return colors.success;
      case 'danger':
        return colors.danger;
      case 'warning':
        return colors.warning;
      case 'primary':
      default:
        return colors.primary;
    }
  };

  const metricColor = getMetricColor();
  const isTrendPositive = type !== 'danger';

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.card,
          borderColor: theme.colors.cardBorder,
        },
        style,
      ]}
    >
      <View style={styles.topRow}>
        <View style={[styles.iconWrapper, { backgroundColor: `${metricColor}15` }]}>
          <Ionicons name={icon} size={18} color={metricColor} />
        </View>
        <Text style={[styles.title, { color: theme.colors.textMuted }]}>
          {title}
        </Text>
      </View>

      <Text style={[styles.value, { color: metricColor }]} numberOfLines={1} adjustsFontSizeToFit>
        {value}
      </Text>

      <View style={styles.bottomRow}>
        {trendValue && (
          <View style={styles.trendRow}>
            <Ionicons
              name={isTrendPositive ? 'arrow-up' : 'arrow-down'}
              size={12}
              color={isTrendPositive ? colors.success : colors.danger}
              style={{ marginRight: 2 }}
            />
            <Text
              style={[
                styles.trendText,
                { color: isTrendPositive ? colors.success : colors.danger },
              ]}
            >
              {trendValue}
            </Text>
          </View>
        )}
        {subtext && (
          <Text style={[styles.subtext, { color: theme.colors.textDim }]} numberOfLines={1}>
            {subtext}
          </Text>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    minWidth: 140,
    flex: 1,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 6,
    elevation: 3,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 10,
  },
  iconWrapper: {
    width: 32,
    height: 32,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 8,
  },
  title: {
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    flexShrink: 1,
  },
  value: {
    fontSize: 26,
    fontWeight: '800',
    letterSpacing: -0.5,
    marginBottom: 8,
  },
  bottomRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
  },
  trendRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginRight: 6,
  },
  trendText: {
    fontSize: 11,
    fontWeight: '700',
  },
  subtext: {
    fontSize: 11,
    fontWeight: '500',
    flexShrink: 1,
  },
});
