import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { colors } from '../theme/colors';

export default function Badge({ label, type = 'info', size = 'md', style, textStyle }) {
  const getTypeColors = () => {
    switch (type) {
      case 'success':
        return { bg: colors.successBg, text: colors.success };
      case 'danger':
      case 'error':
        return { bg: colors.dangerBg, text: colors.danger };
      case 'warning':
        return { bg: colors.warningBg, text: colors.warning };
      case 'primary':
        return { bg: colors.primaryMuted, text: colors.primary };
      case 'info':
      default:
        return { bg: colors.infoBg, text: colors.info };
    }
  };

  const { bg, text } = getTypeColors();
  const isSm = size === 'sm';

  return (
    <View
      style={[
        styles.badge,
        {
          backgroundColor: bg,
          paddingVertical: isSm ? 2 : 4,
          paddingHorizontal: isSm ? 6 : 10,
        },
        style,
      ]}
    >
      <Text
        style={[
          styles.text,
          {
            color: text,
            fontSize: isSm ? 10 : 12,
          },
          textStyle,
        ]}
      >
        {label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    borderRadius: 9999,
    alignSelf: 'flex-start',
    alignItems: 'center',
    justifyContent: 'center',
  },
  text: {
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
});
