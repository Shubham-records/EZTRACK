import React, { createContext, useContext, useState, useEffect } from 'react';
import { useColorScheme } from 'react-native';
import { colors, spacing, borderRadius } from '../theme/colors';

const ThemeContext = createContext();

export const ThemeProvider = ({ children }) => {
  const systemScheme = useColorScheme();
  const [isDark, setIsDark] = useState(true); // Default to sleek gym dark mode

  const toggleTheme = () => setIsDark((prev) => !prev);

  const theme = {
    isDark,
    colors: {
      ...colors,
      palette: isDark ? colors.dark : colors.light,
      background: isDark ? colors.dark.background : colors.light.background,
      surface: isDark ? colors.dark.surface : colors.light.surface,
      surfaceElevated: isDark ? colors.dark.surfaceElevated : colors.light.surfaceElevated,
      border: isDark ? colors.dark.border : colors.light.border,
      borderSubtle: isDark ? colors.dark.borderSubtle : colors.light.borderSubtle,
      text: isDark ? colors.dark.text : colors.light.text,
      textMuted: isDark ? colors.dark.textMuted : colors.light.textMuted,
      textDim: isDark ? colors.dark.textDim : colors.light.textDim,
      card: isDark ? colors.dark.card : colors.light.card,
      cardBorder: isDark ? colors.dark.cardBorder : colors.light.cardBorder,
      inputBg: isDark ? colors.dark.inputBg : colors.light.inputBg,
    },
    spacing,
    borderRadius,
  };

  return (
    <ThemeContext.Provider value={{ isDark, toggleTheme, setIsDark, theme }}>
      {children}
    </ThemeContext.Provider>
  );
};

export const useTheme = () => {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
};
