import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { colors } from '../theme/colors';
import { useTheme } from '../context/ThemeContext';
import Button from './Button';

/** Error view for a bill form that cannot use the gym settings. */
export default function SettingsNeeded({ message, onRetry, testID }) {
  const { theme } = useTheme();
  if (!message) return null;
  return (
    <View testID={testID} style={[styles.box, { backgroundColor: colors.warningBg }]}>
      <Text style={[styles.text, { color: theme.colors.text }]}>{message}</Text>
      <Button testID={`${testID}-retry`} title="Try again" size="sm" onPress={onRetry} />
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderRadius: 10, padding: 12, marginBottom: 12, gap: 8 },
  text: { fontSize: 13, fontWeight: '600' },
});
