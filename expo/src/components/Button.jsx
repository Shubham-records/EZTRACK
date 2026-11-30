import React from 'react';
import { TouchableOpacity, Text, StyleSheet, ActivityIndicator } from 'react-native';
import { useTheme } from '../context/ThemeContext';
import { colors } from '../theme/colors';

export default function Button({
  title,
  onPress,
  variant = 'primary', // 'primary' | 'secondary' | 'outline' | 'danger' | 'ghost'
  size = 'md',        // 'sm' | 'md' | 'lg'
  loading = false,
  disabled = false,
  icon,
  style,
  textStyle,
  testID,
}) {
  const { theme } = useTheme();

  const getVariantStyles = () => {
    switch (variant) {
      case 'secondary':
        return {
          bg: theme.colors.surfaceElevated,
          border: theme.colors.border,
          text: theme.colors.text,
        };
      case 'outline':
        return {
          bg: 'transparent',
          border: theme.colors.borderSubtle,
          text: theme.colors.text,
        };
      case 'danger':
        return {
          bg: colors.danger,
          border: colors.danger,
          text: colors.white,
        };
      case 'ghost':
        return {
          bg: 'transparent',
          border: 'transparent',
          text: colors.primary,
        };
      case 'primary':
      default:
        return {
          bg: colors.primary,
          border: colors.primary,
          text: colors.white,
        };
    }
  };

  const vStyles = getVariantStyles();

  const getSizeStyles = () => {
    switch (size) {
      case 'sm':
        return { py: 8, px: 14, fontSize: 13, minHeight: 36 };
      case 'lg':
        return { py: 16, px: 24, fontSize: 16, minHeight: 52 };
      case 'md':
      default:
        return { py: 12, px: 18, fontSize: 14, minHeight: 46 };
    }
  };

  const sStyles = getSizeStyles();

  return (
    <TouchableOpacity
      testID={testID}
      activeOpacity={0.75}
      onPress={onPress}
      disabled={disabled || loading}
      style={[
        styles.button,
        {
          backgroundColor: vStyles.bg,
          borderColor: vStyles.border,
          paddingVertical: sStyles.py,
          paddingHorizontal: sStyles.px,
          minHeight: sStyles.minHeight,
          opacity: disabled ? 0.5 : 1,
        },
        style,
      ]}
      accessibilityRole="button"
      accessibilityState={{ disabled: disabled || loading }}
    >
      {loading ? (
        <ActivityIndicator size="small" color={vStyles.text} />
      ) : (
        <>
          {icon && <>{icon}</>}
          <Text
            style={[
              styles.text,
              {
                color: vStyles.text,
                fontSize: sStyles.fontSize,
                marginLeft: icon ? 8 : 0,
              },
              textStyle,
            ]}
          >
            {title}
          </Text>
        </>
      )}
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    borderWidth: 1,
  },
  text: {
    fontWeight: '600',
    letterSpacing: 0.2,
  },
});
