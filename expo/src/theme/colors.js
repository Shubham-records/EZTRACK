// EZTRACK Design System Colors & Theme
export const colors = {
  // Brand colors
  primary: '#20b2aa',       // Light Sea Green / Teal brand
  primaryDark: '#0d9488',   // Darker teal for active/pressed
  primaryLight: '#5eead4',  // Light teal for badges/highlights
  primaryMuted: 'rgba(32, 178, 170, 0.15)',

  // Dark Mode Palette (Default for modern sleek gym tech)
  dark: {
    background: '#09090b',    // Zinc 950 deep black/zinc
    surface: '#18181b',       // Zinc 900
    surfaceElevated: '#27272a', // Zinc 800
    border: '#27272a',        // Zinc 800 border
    borderSubtle: '#3f3f46',
    text: '#fafafa',          // Zinc 50
    textMuted: '#a1a1aa',     // Zinc 400
    textDim: '#71717a',       // Zinc 500
    card: '#141416',
    cardBorder: '#232328',
    inputBg: '#1f1f23',
  },

  // Light Mode Palette
  light: {
    background: '#f8fafc',
    surface: '#ffffff',
    surfaceElevated: '#f1f5f9',
    border: '#e2e8f0',
    borderSubtle: '#cbd5e1',
    text: '#0f172a',
    textMuted: '#64748b',
    textDim: '#94a3b8',
    card: '#ffffff',
    cardBorder: '#e2e8f0',
    inputBg: '#f8fafc',
  },

  // Semantic Status Colors
  success: '#10b981',        // Emerald 500
  successBg: 'rgba(16, 185, 129, 0.15)',
  warning: '#f59e0b',        // Amber 500
  warningBg: 'rgba(245, 158, 11, 0.15)',
  danger: '#ef4444',         // Rose/Red 500
  dangerBg: 'rgba(239, 68, 68, 0.15)',
  info: '#3b82f6',           // Blue 500
  infoBg: 'rgba(59, 130, 246, 0.15)',

  // UI Accents
  white: '#ffffff',
  black: '#000000',
  transparent: 'transparent',
};

export const spacing = {
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
  xl: 32,
  xxl: 48,
};

export const borderRadius = {
  sm: 6,
  md: 12,
  lg: 16,
  xl: 24,
  full: 9999,
};
